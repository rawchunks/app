import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SlidersHorizontal, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { Shortcuts } from '@/components/ui/shortcuts';
import { Report } from '@/components/songs/check';
import { Board } from '@/components/daw/board/board';
import {
  Toolbox,
  type ManualToolTab,
  type SamplerVoiceCapture,
} from '@/components/daw/toolbox/toolbox';
import { canBypassScan } from '@/components/daw/toolbox/sampler';
import { Deck } from '@/components/daw/deck/deck';
import type { PreparedEdit } from '@/components/daw/deck/assistant';
import { resolveVoiceTargetTrackId } from '@/components/daw/deck/params';
import { Create as VoiceCreate, type Capture } from '@/components/voice/create';
import { Header } from '@/components/daw/editor/header';
import { Commit } from '@/components/daw/editor/commit';
import { Branch } from '@/components/daw/editor/branch';
import { Export } from '@/components/daw/editor/export';
import { Palette } from '@/components/daw/editor/palette';
import {
  resolveEditorTabQuery,
  useAutosave,
  useCommands,
  useEditorGuide,
  useHydrate,
  useSchedule,
  useShortcuts,
} from '@/components/daw/editor/lifecycle';
import {
  resolveCaptureStemId,
  useJobs,
  useLyrics,
  useOriginalityCheck,
} from '@/components/daw/editor/jobs';
import { dawEngine } from '@/lib/daw/engine';
import {
  bindLoroStoreSync,
  dawDoc,
  isApplyingHistory,
  isHistoryGestureActive,
  isHydratingFromLoro,
  isMasterLocallyModified,
  roomSync,
  syncStoreToLoro,
  useDawStore,
} from '@/lib/daw/store';
import { getDawShortcutGroups } from '@/lib/daw/shortcuts';
import type { WorkbenchTab } from '@/lib/daw/types';
import type { RemixMode, Song, Task } from '@/lib/schema';
import { useOptions } from '@/hooks/use-options';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { isVoiceEligible } from '@/hooks/use-studio';
import { useVoices } from '@/hooks/use-voices';

export interface Props {
  song: Song;
  onBack: () => void;
  className?: string;
}

function mapToolToWorkbench(tool: ManualToolTab): WorkbenchTab {
  if (tool === 'mixer') return 'master';
  if (tool === 'dsp') return 'fx';
  if (tool === 'history') return 'history';
  if (tool === 'keys' || tool === 'drums' || tool === 'strudel' || tool === 'sample') {
    return 'instruments';
  }
  return 'stage';
}

export const Editor: React.FC<Props> = ({ song, onBack, className = '' }) => {
  const tracks = useDawStore((s) => s.tracks);
  const duration = useDawStore((s) => s.duration);
  const bpm = useDawStore((s) => s.bpm);
  const keyScale = useDawStore((s) => s.keyScale);
  const selection = useDawStore((s) => s.selection);
  const takes = useDawStore((s) => s.takes);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const originals = useDawStore((s) => s.originals);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const activeWorkbenchTab = useDawStore((s) => s.activeWorkbenchTab);
  const setActiveWorkbenchTab = useDawStore((s) => s.setActiveWorkbenchTab);
  const setActiveRightTab = useDawStore((s) => s.setActiveRightTab);
  const automationVisible = useDawStore((s) => s.automationVisible);
  const storeCanUndo = useDawStore((s) => s.past.length > 0);
  const storeCanRedo = useDawStore((s) => s.future.length > 0);
  const setBpm = useDawStore((s) => s.setBpm);
  const setSelection = useDawStore((s) => s.setSelection);
  const revertAllChanges = useDawStore((s) => s.revertAllChanges);

  const { userAddress, readAddress, accountId, addresses } = useSelectedUserAddress();
  const addressRef = useRef(userAddress);
  addressRef.current = userAddress;
  const {
    voices,
    refresh: refreshVoices,
    remember: rememberVoice,
  } = useVoices(readAddress);

  const [voiceCreate, setVoiceCreate] = useState<{
    capture: Capture | null;
  } | null>(null);

  const [activeTool, setActiveTool] = useState<ManualToolTab>(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search).get('tab');
      const resolved = resolveEditorTabQuery(p);
      if (resolved) return resolved;
    }
    return 'mixer';
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const p = new URLSearchParams(window.location.search).get('tab');
    const resolved = resolveEditorTabQuery(p);
    if (resolved) {
      setActiveWorkbenchTab(mapToolToWorkbench(resolved));
    }
  }, [setActiveWorkbenchTab]);
  const [mobileFocus, setMobileFocus] = useState<'toolbox' | 'studio'>(() =>
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('tab') === 'studio'
      ? 'studio'
      : 'toolbox',
  );
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);
  const [isCommitModalOpen, setIsCommitModalOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [branchModalTab, setBranchModalTab] = useState<'versions' | 'live' | null>(null);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [activeBranch, setActiveBranch] = useState('main');
  const [liveConnected, setLiveConnected] = useState(false);
  const [livePeerCount, setLivePeerCount] = useState(0);
  const [isReverting, setIsReverting] = useState(false);
  const canUndo = liveConnected ? dawDoc.canUndo() : storeCanUndo;
  const canRedo = liveConnected ? dawDoc.canRedo() : storeCanRedo;

  const [task, setTask] = useState<Task>('edit');
  const [selectedQuality, setSelectedQuality] = useState('');
  const userSelectedQualityRef = useRef(false);
  const [prompts, setPrompts] = useState<Partial<Record<Task, string>>>({});
  const prompt = prompts[task] ?? '';
  const setPrompt = useCallback(
    (value: string) => setPrompts((prev) => ({ ...prev, [task]: value })),
    [task],
  );
  const [stemType, setStemType] = useState('all');
  const [remixStrength, setRemixStrength] = useState(0.65);
  const [remixMode, setRemixMode] = useState<RemixMode>('style');
  const [editMode, setEditMode] = useState<'conservative' | 'balanced' | 'aggressive'>('balanced');
  const [editStrength, setEditStrength] = useState(0.5);
  const [instrument, setInstrument] = useState('guitar');
  const [targetDuration, setTargetDuration] = useState(() => (duration > 0 ? Math.ceil(duration) + 30 : 60));
  const [parameters, setParameters] = useState<Record<string, string | number | string[]>>({});

  const options = useOptions();
  const editing = options.data?.editing;

  useEffect(() => {
    const action = editing?.tasks.find((item) => item.id === task);
    if (action?.modes.length && (!userSelectedQualityRef.current || !action.modes.includes(selectedQuality))) {
      setSelectedQuality(action.modes[0]);
    }
  }, [editing, task, selectedQuality]);

  useEffect(() => {
    if (duration > 0) {
      const maxDur = editing?.duration.max ?? 300;
      setTargetDuration((prev) =>
        prev <= duration ? Math.min(maxDur, Math.ceil(duration) + 30) : Math.min(maxDur, Math.round(prev)),
      );
    }
  }, [duration, editing?.duration.max]);

  const scopeRef = useRef(0);
  const sessionRef = useRef(false);
  const wipHydratedRef = useRef(false);
  const lastWipRef = useRef<Record<string, unknown> | null>(null);
  const pollTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  const lifecycleFnsRef = useRef({
    setProgress: (_value: number | undefined) => {},
    resetLyrics: () => {},
    abortAllStreams: () => {},
    stopLyricsPoll: () => {},
  });

  const prevScopeKeyRef = useRef<{ songId: string; accountId: string | null } | null>(null);

  // MUST run BEFORE useHydrate and useJobs so scopeRef increments before loadSongData() and pollTask() capture it.
  // Keyed by [song.id, accountId] so wallet hydration (null -> account) & EVM<->SVM chain switching NEVER wipe lyrics.
  useEffect(() => {
    const prev = prevScopeKeyRef.current;
    const songChanged = !prev || prev.songId !== song.id;
    const accountSwitched = Boolean(prev && prev.accountId && prev.accountId !== accountId);
    prevScopeKeyRef.current = { songId: song.id, accountId };

    if (songChanged || accountSwitched) {
      scopeRef.current++;
      userSelectedQualityRef.current = false;
      lifecycleFnsRef.current.setProgress(undefined);
      setPrompts({});
      setParameters({});
      lifecycleFnsRef.current.resetLyrics();
    }
    const leave = () => {
      scopeRef.current++;
      lifecycleFnsRef.current.abortAllStreams();
      lifecycleFnsRef.current.stopLyricsPoll();
    };
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, [song.id, accountId]);

  const { pollSongLyrics, handleExtractLyrics, handleAlignLyrics, resetLyrics, stopLyricsPoll } = useLyrics({
    song,
    readAddress,
    effectiveAddress: userAddress,
    addressRef,
    scopeRef,
  });

  const handleHydrateParameters = useCallback(
    (patch: { bpm?: number; keyScale?: string; timeSignature?: string }) => {
      setParameters((prev) => ({
        ...prev,
        ...(patch.bpm && !prev.bpm ? { bpm: patch.bpm } : {}),
        ...(patch.keyScale && !prev.keyScale ? { keyScale: patch.keyScale } : {}),
        ...(patch.timeSignature && !prev.timeSignature ? { timeSignature: patch.timeSignature } : {}),
      }));
    },
    [],
  );
  const handleResetPrompts = useCallback(() => setPrompts({}), []);

  const { loadSongData } = useHydrate({
    song,
    readAddress,
    accountId,
    scopeRef,
    sessionRef,
    wipHydratedRef,
    lastWipRef,
    pollTimersRef,
    pendingSelectionRef,
    onPollLyrics: pollSongLyrics,
    onHydrateParameters: handleHydrateParameters,
    onResetPrompts: handleResetPrompts,
  });

  useAutosave({ song, readAddress, accountId, wipHydratedRef, lastWipRef });
  useSchedule();

  const clearTaskPrompt = useCallback((submittedTask: Task) => {
    setPrompts((prev) => ({ ...prev, [submittedTask]: '' }));
  }, []);

  const {
    activeOpCount,
    isSeparating,
    progress,
    setProgress,
    handleIsolateStems,
    handleApplyEdit,
    handleCancelJob,
    abortAllStreams,
  } =
    useJobs({
      song,
      readAddress,
      addressRef,
      scopeRef,
      pollTimersRef,
      editing,
      task,
      selectedQuality,
      prompt,
      parameters,
      stemType,
      remixStrength,
      remixMode,
      editMode,
      editStrength,
      instrument,
      targetDuration,
      selectedTrackId,
      loadSongData,
      onClearTaskPrompt: clearTaskPrompt,
    });

  lifecycleFnsRef.current = { setProgress, resetLyrics, abortAllStreams, stopLyricsPoll };

  const check = useOriginalityCheck(song);

  useEditorGuide({
    songId: song.id,
    mobileFocus,
    setMobileFocus,
    activeTool,
    setActiveTool,
    task,
    setTask,
    selectedQuality,
    setSelectedQuality,
    isCommitModalOpen,
    setIsCommitModalOpen,
    selection,
    editing,
  });

  const commands = useCommands({
    songDuration: song.duration,
    setActiveTool,
    setMobileFocus,
    setTask,
    promptInputRef,
  });

  useShortcuts({
    songDuration: song.duration,
    selectedTrackId,
    onUndo: commands.handleUndo,
    onRedo: commands.handleRedo,
    onCut: commands.handleCutSegment,
    onCopy: commands.handleCopySegment,
    onPaste: commands.handlePasteSegment,
    onDelete: commands.handleDeleteSegment,
    onOpenCommit: () => {
      setCommitMessage(
        (prev) => prev || `Edit snapshot (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`,
      );
      setIsCommitModalOpen(true);
    },
    onTogglePlay: () => void commands.handleTogglePlay(),
    onAuditionSelection: commands.handleAuditionSelection,
    onToggleLoop: commands.handleToggleLoop,
    onReturnToZero: commands.handleReturnToZero,
    onEditSection: commands.handleEditSection,
    onToggleHelp: () => setIsShortcutsOpen((prev) => !prev),
    onTogglePalette: () => setIsPaletteOpen((prev) => !prev),
  });

  // Immediate audio + host + bus teardown before navigating back
  const handleBack = useCallback(() => {
    dawEngine.stopTransport();
    useDawStore.getState().setPlaying(false);
    dawEngine.resetProject();
    onBack();
  }, [onBack]);

  const handleRevertAll = useCallback(async () => {
    if (isReverting) return;
    setIsReverting(true);
    try {
      await revertAllChanges();
      toast.success('Reverted all changes');
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not revert changes'));
    } finally {
      setIsReverting(false);
    }
  }, [isReverting, revertAllChanges]);

  const handleLiveStatusChange = useCallback((connected: boolean, count: number) => {
    setLiveConnected(connected);
    setLivePeerCount(count);
  }, []);

  // Always-on Loro document binding: remote imports hydrate store+DSP; local edits sync cleanly into dawDoc
  // both solo (for branches/snapshots/audio diff) and live collaborative sessions (scoped per-peer UndoManager).
  useEffect(() => {
    const unsubLoro = bindLoroStoreSync(dawDoc);
    let docTimer: ReturnType<typeof setTimeout> | null = null;

    const unsubStore = useDawStore.subscribe((next, prev) => {
      if (isHydratingFromLoro() || isApplyingHistory()) {
        if (docTimer !== null) {
          clearTimeout(docTimer);
          docTimer = null;
        }
        return;
      }
      if (!next.songId || next.songId !== song.id) return;
      if (roomSync.getStatus() === 'connected' && roomSync.getRole() === 'viewer') return;

      const docChanged =
        next.tracks !== prev.tracks ||
        next.bpm !== prev.bpm ||
        next.duration !== prev.duration ||
        next.timeSignature !== prev.timeSignature ||
        next.sectionEdits !== prev.sectionEdits ||
        next.automationLanes !== prev.automationLanes ||
        next.modRoutes !== prev.modRoutes ||
        next.auxReturns !== prev.auxReturns ||
        next.auxBuses !== prev.auxBuses ||
        next.tempoMap !== prev.tempoMap ||
        next.meterMap !== prev.meterMap ||
        next.markers !== prev.markers ||
        next.vcaGroups !== prev.vcaGroups ||
        next.modMacros !== prev.modMacros ||
        next.modSources !== prev.modSources ||
        next.globalModRoutes !== prev.globalModRoutes ||
        next.controlRoom !== prev.controlRoom;

      if (!docChanged) return;

      const historyStepped = next.past !== prev.past || next.future !== prev.future;
      const isLive = roomSync.getStatus() === 'connected';
      if (historyStepped) {
        if (docTimer !== null) {
          clearTimeout(docTimer);
          docTimer = null;
        }
        if (!isLive) {
          syncStoreToLoro('local:history', false);
        }
        return;
      }

      if (isHistoryGestureActive()) {
        if (docTimer !== null) {
          clearTimeout(docTimer);
          docTimer = null;
        }
        return;
      }

      if (docTimer !== null) clearTimeout(docTimer);
      docTimer = setTimeout(() => {
        docTimer = null;
        if (isHydratingFromLoro() || isApplyingHistory() || isHistoryGestureActive()) return;
        if (roomSync.getStatus() === 'connected' && roomSync.getRole() === 'viewer') return;
        syncStoreToLoro('local:store', isLive);
      }, 45);
    });

    if (useDawStore.getState().songId === song.id && roomSync.getRole() !== 'viewer') {
      syncStoreToLoro('sync:init', false);
    }

    return () => {
      if (docTimer !== null) clearTimeout(docTimer);
      unsubStore();
      unsubLoro();
      roomSync.disconnect();
      dawDoc.reset();
    };
  }, [song.id]);

  useEffect(() => {
    if (!liveConnected || !song.id) return;
    let lastPresenceAt = 0;

    const pushPresenceNow = () => {
      const st = useDawStore.getState();
      const label = userAddress ? `${userAddress.slice(0, 6)}…${userAddress.slice(-4)}` : 'Collaborator';
      roomSync.broadcastPresence(label, st.playhead, st.selectedTrackId, {
        playing: st.isPlaying,
        bpm: st.bpm,
        selection: st.selection,
      });
      lastPresenceAt = Date.now();
    };

    const unsubPresence = useDawStore.subscribe((next, prev) => {
      if (isHydratingFromLoro()) return;
      const presenceChanged =
        next.selectedTrackId !== prev.selectedTrackId ||
        next.isPlaying !== prev.isPlaying ||
        next.selection !== prev.selection ||
        Math.abs(next.playhead - prev.playhead) >= 0.25;

      if (presenceChanged && Date.now() - lastPresenceAt >= 250) {
        pushPresenceNow();
      }
    });

    if (roomSync.getRole() !== 'viewer') {
      if (!roomSync.hasReceivedRemoteState() && !isHydratingFromLoro()) {
        syncStoreToLoro('sync:join', false);
      }
      void roomSync.seedIfRoomEmpty();
    }
    pushPresenceNow();

    return () => {
      unsubPresence();
    };
  }, [liveConnected, song.id, userAddress]);

  const handleCaptureSelectionVoice = useCallback(async () => {
    const st = useDawStore.getState();
    const sel = st.selection;
    if (!sel || sel.end <= sel.start) {
      toast.info('Select a vocal section first');
      return;
    }
    const selDur = Math.max(0.1, sel.end - sel.start);
    const activeTrack =
      st.tracks.find((t) => t.id === st.selectedTrackId) ??
      st.tracks.find((t) => t.id === 'master') ??
      st.tracks[0];
    const activeTake = st.takes.find((tk) => tk.id === st.selectedTrackId);
    const hasSampleInRegion =
      activeTrack?.type === 'sample' ||
      Boolean(activeTrack?.id.startsWith('paste-')) ||
      (activeTrack?.id === 'master' &&
        st.tracks.some(
          (t) =>
            t.type === 'sample' &&
            t.mounted !== false &&
            !t.muted &&
            !t.mixer?.muted &&
            t.clips.some((c) => c.startTime < sel.end && c.startTime + c.duration > sel.start),
        ));
    const isOwnedGenerated = isVoiceEligible(song, addresses) && !hasSampleInRegion;

    let renderedFile: File | undefined;
    if (!isOwnedGenerated && activeTrack) {
      try {
        const blob = await dawEngine.render([activeTrack.id], selDur, false, sel.start, {
          dry: true,
        });
        renderedFile = new File([blob], `${song.title || 'selection'}-voice.wav`, {
          type: 'audio/wav',
        });
      } catch (err) {
        toast.error(sanitizeUiError(err, 'Could not capture selected audio'));
        return;
      }
    }

    const captureStemId = resolveCaptureStemId(st.selectedTrackId, st.tracks, st.takes);
    const captureTrackName = captureStemId
      ? st.tracks.find((t) => t.id === captureStemId)?.name
      : undefined;

    setVoiceCreate({
      capture: {
        songId: song.id,
        songTitle:
          activeTrack && activeTrack.id !== 'master'
            ? `${song.title} · ${activeTrack.name}`
            : song.title,
        trackId: captureStemId,
        trackName: captureTrackName,
        sourceTakeId: activeTake?.id,
        srcAudioUrl: activeTake?.url ?? activeTrack?.originalUrl ?? song.url,
        startSec: sel.start,
        endSec: sel.end,
        durationSec: selDur,
        file: renderedFile,
        isOwnedGenerated,
      },
    });
  }, [addresses, song]);

  const handleCaptureSamplerVoice = useCallback(
    (payload: SamplerVoiceCapture) => {
      const isOwnedGenerated =
        canBypassScan(payload.sourceKind, payload.sourceClipUrl) &&
        isVoiceEligible(song, addresses);
      setVoiceCreate({
        capture: {
          songId: isOwnedGenerated ? song.id : undefined,
          songTitle: payload.name || song.title,
          srcAudioUrl: isOwnedGenerated ? (payload.sourceClipUrl ?? undefined) : undefined,
          startSec: 0,
          endSec: payload.durationSec,
          durationSec: payload.durationSec,
          file: payload.file,
          isOwnedGenerated,
        },
      });
    },
    [addresses, song],
  );

  const handleOpenStage = useCallback(
    (trackId?: string) => {
      const targetId = trackId || resolveVoiceTargetTrackId(tracks, selectedTrackId);
      commands.handleSelectTrack(targetId);
      setActiveWorkbenchTab('stage');
      setMobileFocus('toolbox');
    },
    [commands, selectedTrackId, setActiveWorkbenchTab, tracks],
  );

  const primaryLaneCount = useMemo(
    () => tracks.filter((t) => t.id !== t.activeTakeId).length,
    [tracks],
  );
  const isMultiTrack = primaryLaneCount >= 2;
  const stageMode: 'single' | 'multi' | 'pro' = !isMultiTrack
    ? 'single'
    : automationVisible || activeWorkbenchTab === 'instruments' || activeWorkbenchTab === 'fx'
      ? 'pro'
      : 'multi';

  const isArrangementDirty =
    isMasterLocallyModified({ tracks, sectionEdits, duration }) ||
    tracks.some(
      (t) =>
        t.id !== 'master' &&
        t.mounted !== false &&
        !t.muted &&
        !t.mixer?.muted &&
        (t.clips.length > 0 || Boolean(t.pianoRollNotes?.length) || Boolean(t.strudelCode?.trim())),
    ) ||
    originals.length > 0;

  const handleOpenTool = useCallback(
    (tool: ManualToolTab | 'studio', studioTask?: Task) => {
      if (tool === 'studio') {
        if (studioTask) setTask(studioTask);
        setActiveRightTab('create');
        setMobileFocus('studio');
      } else {
        setActiveTool(tool);
        setActiveWorkbenchTab(mapToolToWorkbench(tool));
        setMobileFocus('toolbox');
      }
    },
    [setActiveRightTab, setActiveWorkbenchTab],
  );

  const handlePaletteSelectTask = useCallback(
    (nextTask: Task, opts?: { remixMode?: RemixMode; isolate6Stem?: boolean }) => {
      userSelectedQualityRef.current = false;
      setTask(nextTask);
      if (opts?.remixMode) setRemixMode(opts.remixMode);
      if (opts?.isolate6Stem) {
        setStemType('all');
        setParameters((prev) => ({
          ...prev,
          isolateMode: '6stem',
          separatorMode: '6stem',
        }));
      }
      setActiveRightTab('create');
      setMobileFocus('studio');
    },
    [setActiveRightTab],
  );

  const handlePrepareEdit = useCallback(
    (draft: PreparedEdit) => {
      const taskMap: Readonly<Record<PreparedEdit['task'], Task>> = {
        edit: 'edit',
        layer: 'lego',
        extend: 'extend',
        accompany: 'complete',
        remix: 'remix',
        extract: 'extract',
        isolate: 'extract',
      };
      const mappedTask = taskMap[draft.task] ?? 'edit';
      const tierModel =
        editing?.tiers?.[draft.qualityTier]?.model ??
        (draft.qualityTier === 'fast'
          ? 'turbo'
          : draft.qualityTier === 'master'
            ? 'sft'
            : 'base');
      const taskAction = editing?.tasks.find((item) => item.id === mappedTask);
      const resolvedModel =
        taskAction?.modes?.length && !taskAction.modes.includes(tierModel)
          ? taskAction.modes[0]
          : tierModel;

      userSelectedQualityRef.current = true;
      setSelectedQuality(resolvedModel);

      if (draft.task === 'isolate') {
        setStemType(draft.separatorMode === 'drum_kit' ? 'drums' : 'all');
      } else if (draft.task === 'extract' && draft.trackName?.trim()) {
        setStemType(draft.trackName.trim().toLowerCase());
      }
      if (draft.task === 'layer' && draft.trackName?.trim()) {
        setInstrument(draft.trackName.trim().toLowerCase());
      }
      if (
        draft.task === 'extend' &&
        typeof draft.startSec === 'number' &&
        typeof draft.endSec === 'number' &&
        draft.endSec > draft.startSec
      ) {
        const maxDur = editing?.duration.max ?? 300;
        const span = Math.max(5, Math.round(draft.endSec - draft.startSec));
        const nextDur =
          duration > 0
            ? draft.endSec > duration
              ? Math.min(maxDur, Math.round(draft.endSec))
              : Math.min(maxDur, Math.ceil(duration) + span)
            : Math.min(maxDur, span);
        setTargetDuration(nextDur);
      }

      setTask(mappedTask);
      setPrompts((prev) => ({ ...prev, [mappedTask]: draft.prompt }));
      setParameters((prev) => {
        const next: Record<string, string | number | string[]> = {
          ...prev,
          qualityTier: draft.qualityTier,
          isolateMode: draft.task === 'isolate' ? '6stem' : 'single',
        };
        if (draft.task === 'isolate') {
          next.separatorMode = draft.separatorMode ?? '6stem';
        } else if (draft.task === 'extract') {
          delete next.separatorMode;
        }
        return next;
      });
      setActiveRightTab('create');
      setMobileFocus('studio');

      const focusPrompt = () => promptInputRef.current?.focus();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focusPrompt);
      } else {
        focusPrompt();
      }
    },
    [duration, editing, setActiveRightTab],
  );

  return (
    <div
      className={`editor-container c1-studio-shell ${className}`}
      data-stage-mode={stageMode}
      data-mobile-focus={mobileFocus}
    >
      <Header
        title={song.title}
        fallbackDuration={song.duration}
        trackCount={primaryLaneCount}
        takeCount={takes.length}
        bpm={bpm}
        bpmMin={editing?.parameters?.bpm?.min}
        bpmMax={editing?.parameters?.bpm?.max}
        activeOpCount={activeOpCount}
        progress={progress}
        canUndo={canUndo}
        canRedo={canRedo}
        activeBranch={activeBranch}
        liveConnected={liveConnected}
        livePeerCount={livePeerCount}
        isReverting={isReverting}
        onBack={handleBack}
        onBpmChange={setBpm}
        onTogglePlay={() => void commands.handleTogglePlay()}
        onStop={commands.handleStop}
        onReturnToZero={commands.handleReturnToZero}
        onToggleLoop={commands.handleToggleLoop}
        onUndo={commands.handleUndo}
        onRedo={commands.handleRedo}
        onRevertAll={userAddress ? () => void handleRevertAll() : undefined}
        onOpenBranches={userAddress ? () => setBranchModalTab('versions') : undefined}
        onOpenLive={userAddress ? () => setBranchModalTab('live') : undefined}
        onOpenExport={() => setIsExportModalOpen(true)}
        onOpenShortcuts={() => setIsShortcutsOpen(true)}
        onOpenPalette={() => setIsPaletteOpen(true)}
        onCancelOps={() => void handleCancelJob()}
      />

      <main className="c1-workspace">
        <section className={`c1-upper-stage is-${stageMode}`} aria-label="Arrangement Timeline">
          <Board
            song={song}
            selectedTrackId={selectedTrackId}
            onSelectTrack={commands.handleSelectTrack}
            onAddTrack={commands.handleAddTrack}
            onOpenTool={handleOpenTool}
            onIsolateStems={userAddress ? () => void handleIsolateStems() : undefined}
            isSeparating={isSeparating}
            onEditSection={commands.handleEditSection}
            onCaptureVoice={userAddress ? () => void handleCaptureSelectionVoice() : undefined}
            languages={options.data?.generation?.languages}
            onExtractLyrics={handleExtractLyrics}
            onAlignLyrics={handleAlignLyrics}
            task={task}
            instrument={instrument}
            canUndo={canUndo}
            canRedo={canRedo}
            onUndo={commands.handleUndo}
            onRedo={commands.handleRedo}
            onOpenCheckModal={check.checkState.isEnabled ? () => check.setIsCheckModalOpen(true) : undefined}
            checkRisk={check.checkState.check?.status === 'ready' ? check.checkState.check.risk : null}
            isCheckingOriginality={check.checkState.isChecking || check.isRenderingCheckAudio}
            onOpenCommitModal={userAddress ? () => setIsCommitModalOpen(true) : undefined}
          />
        </section>

        <section className={`c1-lower-workbench is-${stageMode}`} aria-label="Editor Workbench">
          <div className="c1-mobile-deck-bar" role="tablist" aria-label="Mobile workspace switcher">
            <button
              type="button"
              role="tab"
              aria-selected={mobileFocus === 'toolbox'}
              className={`c1-mobile-deck-pill is-toolbox ${mobileFocus === 'toolbox' ? 'active' : ''}`}
              onClick={() => setMobileFocus('toolbox')}
            >
              <SlidersHorizontal size={12} aria-hidden="true" />
              <span>CONSOLE</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mobileFocus === 'studio'}
              className={`c1-mobile-deck-pill is-studio ${mobileFocus === 'studio' ? 'active' : ''}`}
              onClick={() => setMobileFocus('studio')}
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>AI EDITS</span>
              {activeOpCount > 0 && <span className="c1-dot-live" aria-hidden="true" />}
            </button>
          </div>

          <div className="c1-workbench-left">
            <Toolbox
              activeTool={activeTool}
              onSelectTool={(tool) => {
                if (tool && tool !== 'studio') {
                  setActiveTool(tool);
                  setActiveWorkbenchTab(mapToolToWorkbench(tool));
                }
                setMobileFocus('toolbox');
              }}
              selectedTrackId={selectedTrackId}
              onSelectTrack={commands.handleSelectTrack}
              onCaptureVoice={userAddress ? handleCaptureSamplerVoice : undefined}
              onMobileFocus={() => setMobileFocus('toolbox')}
            />
          </div>

          <div className="c1-workbench-right">
            <Deck
              song={song}
              options={editing}
              optionsError={
                options.error
                  ? sanitizeUiError(options.error, 'Editor tools are temporarily unavailable — please retry')
                  : undefined
              }
              languages={options.data?.generation?.languages}
              parameters={parameters}
              onParametersChange={setParameters}
              task={task}
              onSelectTask={(nextTask) => {
                userSelectedQualityRef.current = false;
                setTask(nextTask);
                setActiveRightTab('create');
                setMobileFocus('studio');
              }}
              prompt={prompt}
              onPromptChange={setPrompt}
              onExtractLyrics={handleExtractLyrics}
              onAlignLyrics={handleAlignLyrics}
              selectedQuality={selectedQuality}
              onQualityChange={(q) => {
                userSelectedQualityRef.current = true;
                setSelectedQuality(q);
              }}
              editMode={editMode}
              onEditModeChange={setEditMode}
              editStrength={editStrength}
              onEditStrengthChange={setEditStrength}
              instrument={instrument}
              onInstrumentChange={setInstrument}
              remixStrength={remixStrength}
              onRemixStrengthChange={setRemixStrength}
              remixMode={remixMode}
              onRemixModeChange={setRemixMode}
              targetDuration={targetDuration}
              onTargetDurationChange={setTargetDuration}
              stemType={stemType}
              onStemTypeChange={setStemType}
              voices={voices}
              onOpenVoiceModal={userAddress ? () => setVoiceCreate({ capture: null }) : undefined}
              onOpenStage={handleOpenStage}
              onPrepareEdit={handlePrepareEdit}
              onExecute={() => void handleApplyEdit()}
              onCancelJob={() => void handleCancelJob()}
              onToggleLoop={commands.handleToggleLoop}
              onUndo={commands.handleUndo}
              processing={activeOpCount > 0}
              progress={progress}
              selectedTrackId={selectedTrackId}
              activeBranch={activeBranch}
              onClearSelection={() => setSelection(null)}
              isFocusedMobile={mobileFocus === 'studio'}
              onFocusMobile={() => setMobileFocus('studio')}
              promptInputRef={promptInputRef}
            />
          </div>
        </section>
      </main>

      <Branch
        isOpen={branchModalTab !== null}
        initialTab={branchModalTab ?? 'versions'}
        songId={song.id}
        songTitle={song.title}
        userAddress={userAddress}
        activeBranch={activeBranch}
        onBranchChange={setActiveBranch}
        onLiveStatusChange={handleLiveStatusChange}
        onSaved={() => loadSongData({ force: true })}
        onClose={() => setBranchModalTab(null)}
        renderBranchFn={(st, opts) => dawEngine.renderBranchState(st, undefined, opts)}
      />

      <Export
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        songId={song.id}
        songTitle={song.title}
        songKey={keyScale}
        activeBranch={activeBranch}
      />

      <Shortcuts
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
        groups={getDawShortcutGroups()}
      />

      <Palette
        isOpen={isPaletteOpen}
        onClose={() => setIsPaletteOpen(false)}
        selectedTrackId={selectedTrackId}
        bpm={bpm}
        bpmMin={editing?.parameters?.bpm?.min}
        bpmMax={editing?.parameters?.bpm?.max}
        onBpmChange={setBpm}
        onSelectTrack={commands.handleSelectTrack}
        onAddTrack={commands.handleAddTrack}
        onOpenTool={handleOpenTool}
        onTogglePlay={() => void commands.handleTogglePlay()}
        onStop={commands.handleStop}
        onReturnToZero={commands.handleReturnToZero}
        onToggleLoop={commands.handleToggleLoop}
        onUndo={commands.handleUndo}
        onRedo={commands.handleRedo}
        onCut={commands.handleCutSegment}
        onCopy={commands.handleCopySegment}
        onPaste={commands.handlePasteSegment}
        onDelete={commands.handleDeleteSegment}
        onIsolateStems={() => void handleIsolateStems()}
        onOpenCommit={() => {
          setCommitMessage(
            (prev) =>
              prev || `Edit snapshot (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`,
          );
          setIsCommitModalOpen(true);
        }}
        onOpenBranches={() => setBranchModalTab('versions')}
        onOpenLive={() => setBranchModalTab('live')}
        onOpenExport={() => setIsExportModalOpen(true)}
        onOpenShortcuts={() => setIsShortcutsOpen(true)}
        onRevertAll={() => void handleRevertAll()}
        onSelectTask={handlePaletteSelectTask}
      />

      <Commit
        isOpen={isCommitModalOpen}
        onClose={() => setIsCommitModalOpen(false)}
        songId={song.id}
        activeBranch={activeBranch}
        userAddress={userAddress}
        message={commitMessage}
        onMessageChange={setCommitMessage}
        onSaved={() => loadSongData({ force: true })}
      />

      <VoiceCreate
        isOpen={voiceCreate !== null}
        onClose={() => setVoiceCreate(null)}
        capture={voiceCreate?.capture ?? null}
        readAddress={readAddress}
        refreshVoices={refreshVoices}
        rememberVoice={rememberVoice}
        onCreated={(voice) => {
          setParameters((prev) => ({
            ...prev,
            voiceId: voice.id,
            voiceMode: voice.trained_ready ? 'trained' : 'instant',
          }));
          if (task !== 'remix' && task !== 'edit' && task !== 'extend') {
            setTask('remix');
            setRemixMode('voice');
          }
          setVoiceCreate(null);
        }}
      />

      <Report
        isOpen={check.isCheckModalOpen}
        onClose={() => check.setIsCheckModalOpen(false)}
        song={song}
        audioUrl={tracks.find((t) => t.id === 'master')?.clips[0]?.url ?? song.url}
        duration={duration > 0 ? duration : song.duration}
        dirty={isArrangementDirty}
        busy={check.isRenderingCheckAudio}
        transport={useDawStore}
        onRun={check.handleRunOriginalityCheck}
        onSeek={check.handleSeekFromReport}
      />
    </div>
  );
};
