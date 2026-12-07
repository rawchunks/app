import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Shortcuts } from '@/components/ui/shortcuts';
import { Report } from '@/components/songs/check';
import { Board } from '@/components/daw/board/board';
import { Toolbox, type ManualToolTab } from '@/components/daw/toolbox/toolbox';
import { Deck } from '@/components/daw/deck/deck';
import { Header } from '@/components/daw/editor/header';
import { Commit } from '@/components/daw/editor/commit';
import { Branch } from '@/components/daw/editor/branch';
import { Export } from '@/components/daw/editor/export';
import {
  useAutosave,
  useCommands,
  useEditorGuide,
  useHydrate,
  useSchedule,
  useShortcuts,
} from '@/components/daw/editor/lifecycle';
import { useJobs, useLyrics, useOriginalityCheck } from '@/components/daw/editor/jobs';
import { dawEngine } from '@/lib/daw/engine';
import { useDawStore, isMasterLocallyModified } from '@/lib/daw/store';
import { getDawShortcutGroups } from '@/lib/daw/shortcuts';
import type { WorkbenchTab } from '@/lib/daw/types';
import type { Song, Task } from '@/lib/schema';
import { useOptions } from '@/hooks/use-options';
import { useSelectedUserAddress } from '@/hooks/use-address';

export interface Props {
  song: Song;
  onBack: () => void;
  className?: string;
}

const VALID_TABS: ReadonlySet<string> = new Set([
  'mixer',
  'keys',
  'drums',
  'strudel',
  'dsp',
  'sample',
  'history',
]);

function mapToolToWorkbench(tool: ManualToolTab): WorkbenchTab {
  if (tool === 'mixer') return 'master';
  if (tool === 'dsp') return 'fx';
  if (tool === 'keys' || tool === 'drums' || tool === 'strudel' || tool === 'sample') {
    return 'instruments';
  }
  return 'stage';
}

export const Editor: React.FC<Props> = ({ song, onBack, className = '' }) => {
  const tracks = useDawStore((s) => s.tracks);
  const duration = useDawStore((s) => s.duration);
  const bpm = useDawStore((s) => s.bpm);
  const selection = useDawStore((s) => s.selection);
  const takes = useDawStore((s) => s.takes);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const originals = useDawStore((s) => s.originals);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const activeWorkbenchTab = useDawStore((s) => s.activeWorkbenchTab);
  const setActiveWorkbenchTab = useDawStore((s) => s.setActiveWorkbenchTab);
  const setActiveRightTab = useDawStore((s) => s.setActiveRightTab);
  const automationVisible = useDawStore((s) => s.automationVisible);
  const canUndo = useDawStore((s) => s.past.length > 0);
  const canRedo = useDawStore((s) => s.future.length > 0);
  const setBpm = useDawStore((s) => s.setBpm);
  const setSelection = useDawStore((s) => s.setSelection);
  const revertAllChanges = useDawStore((s) => s.revertAllChanges);

  const { userAddress, readAddress } = useSelectedUserAddress();
  const addressRef = useRef(userAddress);
  addressRef.current = userAddress;

  const [activeTool, setActiveTool] = useState<ManualToolTab>(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search).get('tab');
      if (p && VALID_TABS.has(p)) return p as ManualToolTab;
    }
    return 'mixer';
  });
  const [mobileFocus, setMobileFocus] = useState<'toolbox' | 'studio'>(() =>
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('tab') === 'studio'
      ? 'studio'
      : 'toolbox',
  );
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [isCommitModalOpen, setIsCommitModalOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [branchModalTab, setBranchModalTab] = useState<'versions' | 'live' | null>(null);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [activeBranch, setActiveBranch] = useState('main');
  const [liveConnected, setLiveConnected] = useState(false);
  const [livePeerCount, setLivePeerCount] = useState(0);
  const [isReverting, setIsReverting] = useState(false);

  const [task, setTask] = useState<Task>('edit');
  const [selectedQuality, setSelectedQuality] = useState('');
  const userSelectedQualityRef = useRef(false);
  const [prompts, setPrompts] = useState<Partial<Record<Task, string>>>({});
  const prompt = prompts[task] ?? '';
  const setPrompt = useCallback(
    (value: string) => setPrompts((prev) => ({ ...prev, [task]: value })),
    [task],
  );
  const [stemType, setStemType] = useState('vocals');
  const [remixStrength, setRemixStrength] = useState(0.65);
  const [remixMode, setRemixMode] = useState<'style' | 'preserve'>('style');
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

  // MUST run BEFORE useHydrate and useJobs so scopeRef increments before loadSongData() and pollTask() capture it
  useEffect(() => {
    scopeRef.current++;
    userSelectedQualityRef.current = false;
    lifecycleFnsRef.current.setProgress(undefined);
    setPrompts({});
    setParameters({});
    lifecycleFnsRef.current.resetLyrics();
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
  }, [song.id, readAddress]);

  const { pollSongLyrics, handleExtractLyrics, handleAlignLyrics, resetLyrics, stopLyricsPoll } = useLyrics({
    song,
    readAddress,
    effectiveAddress: userAddress,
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

  useAutosave({ song, readAddress, wipHydratedRef, lastWipRef });
  useSchedule();

  const clearTaskPrompt = useCallback((submittedTask: Task) => {
    setPrompts((prev) => ({ ...prev, [submittedTask]: '' }));
  }, []);

  const { activeOpCount, isSeparating, progress, setProgress, handleIsolateStems, handleApplyEdit, abortAllStreams } =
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
      toast.error(err instanceof Error ? err.message : 'Could not revert changes');
    } finally {
      setIsReverting(false);
    }
  }, [isReverting, revertAllChanges]);

  const handleLiveStatusChange = useCallback((connected: boolean, count: number) => {
    setLiveConnected(connected);
    setLivePeerCount(count);
  }, []);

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
        onRevertAll={() => void handleRevertAll()}
        onOpenBranches={() => setBranchModalTab('versions')}
        onOpenLive={() => setBranchModalTab('live')}
        onOpenExport={() => setIsExportModalOpen(true)}
        onOpenShortcuts={() => setIsShortcutsOpen(true)}
      />

      <main className="c1-workspace">
        <section className={`c1-upper-stage is-${stageMode}`} aria-label="Arrangement Timeline">
          <Board
            song={song}
            selectedTrackId={selectedTrackId}
            onSelectTrack={commands.handleSelectTrack}
            onAddTrack={commands.handleAddTrack}
            onOpenTool={(tool, studioTask) => {
              if (tool === 'studio') {
                if (studioTask) setTask(studioTask);
                setActiveRightTab('create');
                setMobileFocus('studio');
              } else {
                const nextTool = tool as ManualToolTab;
                setActiveTool(nextTool);
                setActiveWorkbenchTab(mapToolToWorkbench(nextTool));
                setMobileFocus('toolbox');
              }
            }}
            onIsolateStems={() => void handleIsolateStems()}
            isSeparating={isSeparating}
            onEditSection={commands.handleEditSection}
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
            onOpenCommitModal={() => setIsCommitModalOpen(true)}
          />
        </section>

        <section className={`c1-lower-workbench is-${stageMode}`} aria-label="Studio Workbench">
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
              onMobileFocus={() => setMobileFocus('toolbox')}
            />
          </div>

          <div className="c1-workbench-right">
            <Deck
              song={song}
              options={editing}
              optionsError={options.error?.message}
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
              onExecute={() => void handleApplyEdit()}
              onToggleLoop={commands.handleToggleLoop}
              onUndo={commands.handleUndo}
              processing={activeOpCount > 0}
              progress={progress}
              selectedTrackId={selectedTrackId}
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
        userAddress={userAddress}
        activeBranch={activeBranch}
        onBranchChange={setActiveBranch}
        onLiveStatusChange={handleLiveStatusChange}
        onSaved={loadSongData}
        onClose={() => setBranchModalTab(null)}
      />

      <Export
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        songTitle={song.title}
      />

      <Shortcuts
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
        groups={getDawShortcutGroups()}
      />

      <Commit
        isOpen={isCommitModalOpen}
        onClose={() => setIsCommitModalOpen(false)}
        songId={song.id}
        userAddress={userAddress}
        message={commitMessage}
        onMessageChange={setCommitMessage}
        onSaved={loadSongData}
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
