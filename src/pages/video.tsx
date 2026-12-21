import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Shortcuts } from '@/components/ui/shortcuts';
import { useOptions } from '@/hooks/use-options';
import { useMedia } from '@/hooks/use-viewport';
import type { Song } from '@/lib/schema';
import type { EditKind, Master } from '@/lib/video/types';
import { estimateSketchChoice } from '@/lib/video/pricing';
import { Header, Overflow, Toolbar } from '@/components/video/chrome';
import { Director } from '@/components/video/director';
import { Inspector } from '@/components/video/inspector';
import {
  VIDEO_SHORTCUT_GROUPS,
  type AssetDraft,
  type CenterView,
  type DetailState,
  type ImageScale,
  type MobilePane,
  type PromptDraft,
  type RailTab,
  type Scope,
  type ShotTab,
} from '@/components/video/meta';
import { AssetModal } from '@/components/video/modals/asset';
import { CinemaModal } from '@/components/video/modals/cinema';
import { ConceptsModal } from '@/components/video/modals/concepts';
import { DetailModal, DiscardDialog, PromptModal, SketchModal, UpscaleModal } from '@/components/video/modals/dialogs';
import {
  findStyleMeta,
  MAX_CONCEPT_STYLES,
  StylesModal,
  summarizeStyleSelection,
} from '@/components/video/modals/styles';
import { usePipeline } from '@/components/video/pipeline';
import { usePlayback } from '@/components/video/playback';
import { Player } from '@/components/video/player';
import { MobileNav, Rail } from '@/components/video/rail';
import { Refs } from '@/components/video/refs';
import { Storyboard } from '@/components/video/storyboard';
import { Timeline } from '@/components/video/timeline';

export interface Props {
  song: Song;
  onBack: () => void;
  onSongUpdated?: (song: Song) => void;
}

export const Video: React.FC<Props> = ({ song: initialSong, onBack, onSongUpdated }) => {
  const baseId = useId();
  const isCompactViewport = useMedia('(max-width: 640px)');
  const isTabletViewport = useMedia('(max-width: 960px)');
  const isShortViewport = useMedia('(max-height: 760px)');

  const [centerView, setCenterView] = useState<CenterView>('player');
  const [railTab, setRailTab] = useState<RailTab>('director');
  const [shotTab, setShotTab] = useState<ShotTab>('frames');
  const [mobilePane, setMobilePane] = useState<MobilePane>('player');
  const [scope, setScope] = useState<Scope>('song');

  // Modals, popovers, and transient form drafts
  const [cinemaOpen, setCinemaOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [promptEditor, setPromptEditor] = useState<PromptDraft | null>(null);
  const [assetDraft, setAssetDraft] = useState<AssetDraft | null>(null);

  const [conceptsModalOpen, setConceptsModalOpen] = useState(false);
  const [stylesModalOpen, setStylesModalOpen] = useState(false);
  const [stylesModalMode, setStylesModalMode] = useState<'multi' | 'single-concept' | 'storyboard'>('multi');
  const [singleConceptStyle, setSingleConceptStyle] = useState<string>('auto');
  const [selectedConceptId, setSelectedConceptId] = useState<string | null>(null);
  const [conceptFollowUp, setConceptFollowUp] = useState('');
  const [conceptEditScope, setConceptEditScope] = useState<'single' | 'all'>('single');

  const [sketchModalOpen, setSketchModalOpen] = useState(false);
  const [sketchChoiceMode, setSketchChoiceMode] = useState<'none' | 'half' | 'all'>('half');
  const [upscaleDialog, setUpscaleDialog] = useState<null | 'assemble' | 'save'>(null);
  const [upscaleChoice, setUpscaleChoice] = useState<Master>('none');
  const [assembleNote, setAssembleNote] = useState('');

  const [chatInput, setChatInput] = useState('');
  const [frameImageSize, setFrameImageSize] = useState<ImageScale>('1K');
  const [assetImageSize, setAssetImageSize] = useState<ImageScale>('2K');
  const [frameEditTarget, setFrameEditTarget] = useState<'start' | 'end' | null>(null);
  const [frameEditInput, setFrameEditInput] = useState('');
  const [clipEditInput, setClipEditInput] = useState('');
  const [clipEditKind, setClipEditKind] = useState<EditKind>('restyle');
  const [retakeFrom, setRetakeFrom] = useState('1.0');
  const [retakeTo, setRetakeTo] = useState('3.0');

  const overflowBtnRef = useRef<HTMLButtonElement | null>(null);
  const detailAnchorRef = useRef<HTMLElement | null>(null);
  const conceptsAutoOpenedRef = useRef<string | null>(null);
  const sketchAutoOpenedRevRef = useRef<number>(-1);
  const playbackBridgeRef = useRef({
    setStageView: (_v: 'full' | 'shot') => {},
    hydrateSelection: (_secId: string | null, _shotId: string | null, _replace: boolean) => {},
    clearSelection: () => {},
  });

  const focusPane = useCallback((pane: MobilePane) => {
    setMobilePane(pane);
    if (pane === 'player' || pane === 'storyboard') setCenterView(pane);
    else setRailTab(pane);
  }, []);

  const pipe = usePipeline({
    initialSong,
    onSongUpdated,
    focusPane,
    setStageView: (v) => playbackBridgeRef.current.setStageView(v),
    openConceptsModal: () => setConceptsModalOpen(true),
    closeConceptsModal: () => setConceptsModalOpen(false),
    onHydrateSelection: (secId, shotId, replace) =>
      playbackBridgeRef.current.hydrateSelection(secId, shotId, replace),
    onClearSelection: () => playbackBridgeRef.current.clearSelection(),
  });

  const cancelFrameEdit = useCallback(() => {
    if (!frameEditTarget) return false;
    setFrameEditTarget(null);
    setFrameEditInput('');
    return true;
  }, [frameEditTarget]);

  const toggleShortcuts = useCallback(() => setShortcutsOpen((prev) => !prev), []);

  const play = usePlayback({
    song: pipe.song,
    score: pipe.score,
    wip: pipe.wip,
    sections: pipe.sections,
    shots: pipe.shots,
    hasPlan: pipe.hasPlan,
    readyCount: pipe.readyCount,
    masterVideoUrl: pipe.masterVideoUrl,
    busyShotIds: pipe.busyShotIds,
    isPlanningFresh: pipe.isPlanningFresh,
    centerView,
    railTab,
    mobilePane,
    isTabletViewport,
    loadError: pipe.loadError,
    cinemaOpen,
    setCinemaOpen,
    toggleShortcuts,
    focusPane,
    onSplitShot: pipe.handleSplitShot,
    onCancelFrameEdit: cancelFrameEdit,
  });

  playbackBridgeRef.current = {
    setStageView: play.setStageView,
    hydrateSelection: play.hydrateSelection,
    clearSelection: play.clearSelection,
  };

  // Auto-open 3-Concept modal when fresh concept options arrive
  useEffect(() => {
    if (!pipe.hasPendingConcepts) {
      if (pipe.wip?.concepts?.approvedId || pipe.hasPlan) setConceptsModalOpen(false);
      return;
    }
    const idsKey = pipe.conceptOptions.map((c) => c.id).join('|');
    setSelectedConceptId((prev) => {
      if (prev && pipe.conceptOptions.some((c) => c.id === prev)) return prev;
      const preferred = pipe.wip?.concepts?.selectedId;
      return preferred && pipe.conceptOptions.some((c) => c.id === preferred)
        ? preferred
        : pipe.conceptOptions[0]?.id ?? null;
    });
    if (conceptsAutoOpenedRef.current !== idsKey) {
      conceptsAutoOpenedRef.current = idsKey;
      setConceptsModalOpen(true);
    }
  }, [pipe.hasPendingConcepts, pipe.conceptOptions, pipe.wip?.concepts?.selectedId, pipe.wip?.concepts?.approvedId, pipe.hasPlan]);

  // Auto-open Sketch Choice modal after fresh storyboard creation
  useEffect(() => {
    if (!pipe.wip?.sketchPromptPending || !pipe.hasPlan) return;
    if (sketchAutoOpenedRevRef.current === pipe.wip.rev) return;
    if (estimateSketchChoice(pipe.wip.plan).unsketchedCount <= 0) return;
    sketchAutoOpenedRevRef.current = pipe.wip.rev;
    setSketchChoiceMode('half');
    setSketchModalOpen(true);
  }, [pipe.wip?.sketchPromptPending, pipe.wip?.rev, pipe.wip?.plan, pipe.hasPlan]);

  // Reset inline frame-edit state when switching shots
  useEffect(() => {
    setFrameEditTarget(null);
    setFrameEditInput('');
  }, [play.selectedShotId]);

  // Sync single-concept style draft with currently selected concept card
  useEffect(() => {
    const active = pipe.conceptOptions.find((c) => c.id === selectedConceptId) ?? pipe.conceptOptions[0];
    setSingleConceptStyle(active?.style && active.style !== 'auto' ? active.style : 'auto');
  }, [selectedConceptId, pipe.conceptOptions]);

  // Keep retake bounds aligned to selected shot duration
  useEffect(() => {
    const shot = play.selectedShot;
    if (!shot) return;
    const rawDur =
      typeof shot.qa?.durationSec === 'number' && Number.isFinite(shot.qa.durationSec)
        ? shot.qa.durationSec
        : shot.endSec - shot.startSec;
    const dur = Math.max(2.0, Number.isFinite(rawDur) ? rawDur : 2.0);
    const from = Math.min(1.0, Math.max(0.3, dur * 0.25));
    const to = Math.max(from + 0.7, dur - 0.3);
    setRetakeFrom(from.toFixed(1));
    setRetakeTo(to.toFixed(1));
  }, [play.selectedShot?.id, play.selectedShot?.qa?.durationSec, play.selectedShot?.startSec, play.selectedShot?.endSec]);

  const openDetail = useCallback((anchorEl: HTMLElement | null, payload: DetailState) => {
    setDetail((prev) => {
      if (prev && anchorEl && detailAnchorRef.current === anchorEl) {
        detailAnchorRef.current = null;
        return null;
      }
      detailAnchorRef.current = anchorEl;
      return payload;
    });
  }, []);

  const closeDetail = useCallback(() => {
    detailAnchorRef.current = null;
    setDetail(null);
  }, []);

  const handlePlanSubmit = useCallback(
    (instruction?: string, overrideScope?: Scope, overrideSectionId?: string) => {
      const text = instruction ?? chatInput;
      setChatInput('');
      void pipe.submitPlan({
        instruction: text,
        scope,
        sectionId: play.selectedSection?.id,
        shotId: play.selectedShot?.id,
        conceptScope: conceptEditScope,
        selectedConceptId,
        overrideScope,
        overrideSectionId,
      });
    },
    [chatInput, pipe, scope, play.selectedSection?.id, play.selectedShot?.id, conceptEditScope, selectedConceptId],
  );

  const handleOpenUpscale = (mode: 'assemble' | 'save') => {
    if (mode === 'save' && pipe.wip?.masterResolution === '4k') {
      void pipe.save();
      return;
    }
    setUpscaleChoice('none');
    setAssembleNote('');
    setUpscaleDialog(mode);
  };

  const handleConfirmUpscale = () => {
    const mode = upscaleDialog;
    const choice = upscaleChoice;
    const note = assembleNote.trim() || undefined;
    setUpscaleDialog(null);
    if (!mode) return;
    if (mode === 'save') {
      if (choice === 'none') void pipe.save();
      else void pipe.upscaleMaster(choice, true);
    } else {
      void pipe.assembleMaster(note, choice, false);
    }
  };

  const handleSavePromptEditor = () => {
    if (!promptEditor) return;
    const { kind, shotId, value } = promptEditor;
    if (kind === 'scene' || kind === 'startFrame' || kind === 'endFrame') {
      const patch =
        kind === 'scene' ? { prompt: value } : kind === 'startFrame' ? { startFramePrompt: value } : { endFramePrompt: value };
      pipe.patchShotLocal(shotId, patch);
      void pipe.handleShotPatch(shotId, patch);
    } else {
      setClipEditInput(value);
    }
    setPromptEditor(null);
  };

  const handleRenderBatch = () =>
    void pipe.renderShots({ onlyUnrendered: pipe.readyCount > 0 && pipe.remainingRenderCount > 0 });

  const { data: optionsData } = useOptions();
  const styleCategories = optionsData?.video?.styles;
  const quality = pipe.wip?.quality ?? '720p';
  const boardStyles = Array.isArray(pipe.wip?.styles)
    ? pipe.wip.styles.filter((s) => Boolean(s) && s !== 'auto').slice(0, MAX_CONCEPT_STYLES)
    : pipe.wip?.style && pipe.wip.style !== 'auto'
      ? [pipe.wip.style]
      : [];
  const storyboardStyle = pipe.wip?.style && pipe.wip.style !== 'auto' ? [pipe.wip.style] : [];
  const directorStyles = pipe.hasPlan ? storyboardStyle : boardStyles;
  const directorStyleSummary = summarizeStyleSelection(
    styleCategories,
    directorStyles,
    pipe.hasPlan ? 1 : MAX_CONCEPT_STYLES,
  );
  const conceptsActiveStyles =
    conceptEditScope === 'single'
      ? singleConceptStyle !== 'auto'
        ? [singleConceptStyle]
        : []
      : boardStyles;
  const conceptsStyleSummary = summarizeStyleSelection(
    styleCategories,
    conceptsActiveStyles,
    conceptEditScope === 'single' ? 1 : MAX_CONCEPT_STYLES,
  );
  const resolveStyleLabel = useCallback(
    (styleId?: string) => findStyleMeta(styleCategories, styleId).label,
    [styleCategories],
  );
  const openStylesFor = useCallback((mode: 'multi' | 'single-concept' | 'storyboard') => {
    setStylesModalMode(mode);
    setStylesModalOpen(true);
  }, []);
  const modalMaxSelect = stylesModalMode === 'multi' ? MAX_CONCEPT_STYLES : 1;
  const modalStyleValues =
    stylesModalMode === 'single-concept'
      ? singleConceptStyle !== 'auto'
        ? [singleConceptStyle]
        : []
      : stylesModalMode === 'storyboard'
        ? storyboardStyle
        : boardStyles;
  const handleStylesModalChange = (nextStyles: string[]) => {
    if (stylesModalMode === 'single-concept') {
      setSingleConceptStyle(nextStyles[0] ?? 'auto');
      return;
    }
    void pipe.changeStyles(nextStyles);
  };
  const hasOverflowActions = pipe.hasPlan || Boolean(pipe.downloadableUrl) || isCompactViewport;
  const selectedEdlCut = play.selectedShot ? pipe.edlCutByShotId.get(play.selectedShot.id) ?? null : null;

  return (
    <div className="video-studio" data-mobile-pane={mobilePane}>
      <input
        ref={pipe.uploadInputRef}
        name="uploadImage"
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="video-hidden-input"
        onChange={pipe.handleFileSelected}
      />

      <Header
        song={pipe.song}
        score={pipe.score}
        hasPlan={pipe.hasPlan}
        readyCount={pipe.readyCount}
        sketchedCount={pipe.sketchedCount}
        shotCount={pipe.shots.length}
        playing={play.playing}
        loop={play.loop}
        displayTime={play.displayTime}
        durationSec={play.durationSec}
        onBack={onBack}
        onTogglePlay={play.togglePlay}
        onStop={play.stop}
        onReturnToZero={play.returnToZero}
        onToggleLoop={play.toggleLoop}
        onOpenShortcuts={() => setShortcutsOpen(true)}
      />

      {pipe.loadError ? (
        <div className="video-center-state">
          <div className="alert alert-error video-load-alert" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <span className="video-alert-body">{pipe.loadError}</span>
          </div>
          <div className="video-load-actions">
            <Button variant="primary" size="sm" onClick={pipe.retryLoad}>
              <RefreshCw size={13} /> Retry
            </Button>
            <Button variant="ghost" size="sm" onClick={onBack}>
              Return to Workspace
            </Button>
          </div>
        </div>
      ) : (
        <>
          <Toolbar
            baseId={baseId}
            centerView={centerView}
            score={pipe.score}
            quality={quality}
            hasPlan={pipe.hasPlan}
            hasPendingConcepts={pipe.hasPendingConcepts}
            hasApprovedConcept={pipe.hasApprovedConcept}
            conceptCount={pipe.conceptOptions.length}
            sectionCount={pipe.sections.length}
            shotCount={pipe.shots.length}
            readyCount={pipe.readyCount}
            sketchedCount={pipe.sketchedCount}
            unsketchedCount={pipe.unsketchedCount}
            sketchEstimate={pipe.sketchEstimate}
            remainingRenderCount={pipe.remainingRenderCount}
            renderBatchCr={pipe.renderBatchCr}
            hasAssembledMaster={pipe.hasAssembledMaster}
            isAssemblyStale={pipe.isAssemblyStale}
            downloadableUrl={pipe.downloadableUrl}
            downloadingKey={pipe.downloadingKey}
            heroCta={pipe.heroCta}
            isPlanningFresh={pipe.isPlanningFresh}
            isSketchingAll={pipe.isSketchingAll}
            isAssembling={pipe.isAssembling}
            busySaving={pipe.busySaving}
            runningOpsCount={pipe.runningOpsCount}
            hasOverflowActions={hasOverflowActions}
            overflowOpen={overflowOpen}
            overflowBtnRef={overflowBtnRef}
            onFocusPane={focusPane}
            onQualityChange={(q) => void pipe.changeQuality(q)}
            onStopPipeline={() => void pipe.stopPipeline()}
            onOpenConcepts={() => setConceptsModalOpen(true)}
            onStartPlan={() => handlePlanSubmit()}
            onOpenSketchModal={() => {
              setSketchChoiceMode('half');
              setSketchModalOpen(true);
            }}
            onRenderBatch={handleRenderBatch}
            onOpenUpscale={handleOpenUpscale}
            onDownloadMaster={() => void pipe.downloadMaster()}
            onOpenDiscard={() => setDiscardOpen(true)}
            onToggleOverflow={() => setOverflowOpen((prev) => !prev)}
          />

          {pipe.activeWipError && (
            <div className="alert alert-error video-wip-alert" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span className="video-alert-body">{pipe.activeWipError}</span>
              <button
                type="button"
                className="video-alert-dismiss"
                onClick={pipe.dismissWipError}
                aria-label="Dismiss error"
              >
                <X size={13} />
              </button>
            </div>
          )}

          <div className="video-body">
            <main className="video-main">
              {centerView === 'player' && (
                <div className="video-player-view" role="tabpanel" aria-labelledby={`${baseId}-tab-player`}>
                  <Player
                    song={pipe.song}
                    score={pipe.score}
                    hasPlan={pipe.hasPlan}
                    isPlanning={pipe.isPlanning}
                    playing={play.playing}
                    stageView={play.stageView}
                    railTab={railTab}
                    readyCount={pipe.readyCount}
                    failedCount={pipe.failedCount}
                    allShotsReady={pipe.allShotsReady}
                    masterVideoUrl={pipe.masterVideoUrl}
                    selectedShot={play.selectedShot}
                    stageShot={play.stageShot}
                    stageSection={play.stageSection}
                    hasExpandableVisual={play.hasExpandableVisual}
                    downloadingKey={pipe.downloadingKey}
                    slotARef={play.slotARef}
                    slotBRef={play.slotBRef}
                    onTogglePlay={play.togglePlay}
                    onSetStageView={play.setStageView}
                    onSeek={play.seekTo}
                    onSelectTake={(id, takeId) => void pipe.handleShotPatch(id, { activeTakeId: takeId })}
                    onRetryFailed={() => void pipe.renderShots({ onlyUnrendered: true })}
                    onDownloadShot={(shot) => void pipe.downloadShot(shot)}
                    onFocusPane={focusPane}
                    onOpenCinema={() => setCinemaOpen(true)}
                  />

                  <Timeline
                    song={pipe.song}
                    score={pipe.score}
                    hasPlan={pipe.hasPlan}
                    sections={pipe.sections}
                    shots={pipe.shots}
                    selectedSection={play.selectedSection}
                    selectedShot={play.selectedShot}
                    completedSectionIds={pipe.completedSectionIds}
                    sketchingIds={pipe.sketchingIds}
                    busyFrames={pipe.busyFrames}
                    busyShotIds={pipe.busyShotIds}
                    isSketchingAll={pipe.isSketchingAll}
                    isPlanningFresh={pipe.isPlanningFresh}
                    playing={play.playing}
                    stageView={play.stageView}
                    deckVisual={play.deckVisual}
                    durationSec={play.durationSec}
                    displayTime={play.displayTime}
                    isCompactViewport={isCompactViewport}
                    isTabletViewport={isTabletViewport}
                    edlCutByShotId={pipe.edlCutByShotId}
                    playheadRef={play.playheadRef}
                    railPlayheadRef={play.railPlayheadRef}
                    onSelectSection={play.selectSection}
                    onSelectShot={play.selectShot}
                    onSetStageView={play.setStageView}
                    onSeek={play.seekTo}
                    onScrubSeek={play.scrubSeek}
                    onSketchSection={(secId) => void pipe.sketchSection(secId)}
                    onRenderSection={(secId) => void pipe.renderShots({ sectionId: secId })}
                    onRenderShot={(shotId) => void pipe.renderShots({ shotId })}
                    onFocusPane={focusPane}
                    onOpenDetail={openDetail}
                  />
                </div>
              )}

              {centerView === 'storyboard' && (
                <Storyboard
                  baseId={baseId}
                  songTitle={pipe.song.title}
                  hasPlan={pipe.hasPlan}
                  isPlanning={pipe.isPlanning}
                  isPlanningFresh={pipe.isPlanningFresh}
                  isSketchingAll={pipe.isSketchingAll}
                  bible={pipe.wip?.plan?.bible ?? null}
                  sections={pipe.sections}
                  selectedSection={play.selectedSection}
                  selectedShot={play.selectedShot}
                  sketchingIds={pipe.sketchingIds}
                  busyFrames={pipe.busyFrames}
                  busyShotIds={pipe.busyShotIds}
                  isCompactViewport={isCompactViewport}
                  isTabletViewport={isTabletViewport}
                  isShortViewport={isShortViewport}
                  edlCutByShotId={pipe.edlCutByShotId}
                  onStartPlan={() => handlePlanSubmit()}
                  onSelectSection={play.selectSection}
                  onSelectShot={play.selectShot}
                  onSketchSection={(secId) => void pipe.sketchSection(secId)}
                  onRenderSection={(secId) => void pipe.renderShots({ sectionId: secId })}
                  onReplanSection={(secId) => handlePlanSubmit('', 'section', secId)}
                  onSketchShot={(shotId) =>
                    void pipe.generateFrame(shotId, 'start', { edit: false, imageSize: frameImageSize })
                  }
                  onRenderShot={(shotId) => void pipe.renderShots({ shotId })}
                  onOpenDetail={openDetail}
                />
              )}
            </main>

            <Rail
              baseId={baseId}
              railTab={railTab}
              assetCount={pipe.bibleAssets.length}
              onFocusPane={focusPane}
            >
              {railTab === 'director' && (
                <Director
                  baseId={baseId}
                  hasPlan={pipe.hasPlan}
                  isPlanning={pipe.isPlanning}
                  isPlanningFresh={pipe.isPlanningFresh}
                  hasRunningPipeline={pipe.hasRunningPipeline}
                  runningOpsCount={pipe.runningOpsCount}
                  elapsedSec={pipe.elapsedSec}
                  ops={pipe.ops}
                  steps={pipe.steps}
                  visibleSteps={pipe.visibleSteps}
                  hiddenStepCount={pipe.hiddenStepCount}
                  thoughtStream={pipe.thoughtStream}
                  sections={pipe.sections}
                  shots={pipe.shots}
                  completedSectionIds={pipe.completedSectionIds}
                  edl={pipe.wip?.edl ?? null}
                  isAssemblyStale={pipe.isAssemblyStale}
                  messages={pipe.wip?.messages ?? []}
                  scope={scope}
                  selectedSection={play.selectedSection}
                  selectedShot={play.selectedShot}
                  chatInput={chatInput}
                  styleCount={directorStyleSummary.count}
                  styleLabel={directorStyleSummary.label}
                  styleFullLabel={directorStyleSummary.fullLabel}
                  styleDescription={directorStyleSummary.description}
                  onChatInputChange={setChatInput}
                  onScopeChange={setScope}
                  onOpenStyles={() => openStylesFor(pipe.hasPlan ? 'storyboard' : 'multi')}
                  onResetStyle={() => void pipe.changeStyles([])}
                  onSubmitPlan={(raw) => handlePlanSubmit(raw)}
                  onStopPipeline={() => void pipe.stopPipeline()}
                  onCancelOp={(op) => void pipe.cancelOp(op)}
                  onClearActivity={pipe.clearActivity}
                  onOpenDetail={openDetail}
                />
              )}

              {railTab === 'shot' && (
                <Inspector
                  baseId={baseId}
                  selectedShot={play.selectedShot}
                  sectionShots={play.selectedSection?.shots ?? []}
                  bibleAssets={pipe.bibleAssets}
                  selectedEdlCut={selectedEdlCut}
                  shotTab={shotTab}
                  onShotTabChange={setShotTab}
                  frameImageSize={frameImageSize}
                  onFrameImageSizeChange={setFrameImageSize}
                  frameEditTarget={frameEditTarget}
                  frameEditInput={frameEditInput}
                  onFrameEditTargetChange={setFrameEditTarget}
                  onFrameEditInputChange={setFrameEditInput}
                  clipEditInput={clipEditInput}
                  onClipEditInputChange={setClipEditInput}
                  clipEditKind={clipEditKind}
                  onClipEditKindChange={setClipEditKind}
                  retakeFrom={retakeFrom}
                  retakeTo={retakeTo}
                  onRetakeFromChange={setRetakeFrom}
                  onRetakeToChange={setRetakeTo}
                  busyFrames={pipe.busyFrames}
                  sketchingIds={pipe.sketchingIds}
                  busyShotIds={pipe.busyShotIds}
                  isPlanningFresh={pipe.isPlanningFresh}
                  downloadingKey={pipe.downloadingKey}
                  onPatchShotLocal={pipe.patchShotLocal}
                  onPatchShot={(id, patch) => void pipe.handleShotPatch(id, patch)}
                  onSplitShot={(shot) => pipe.handleSplitShot(shot, play.timeSecRef.current)}
                  onDownloadShot={(shot) => void pipe.downloadShot(shot)}
                  onRenderShot={(shotId) => void pipe.renderShots({ shotId })}
                  onGenerateFrame={(shotId, target, edit) => {
                    void pipe
                      .generateFrame(shotId, target, {
                        edit,
                        instruction: edit ? frameEditInput : undefined,
                        imageSize: frameImageSize,
                      })
                      .then((ok) => {
                        if (ok && edit) {
                          setFrameEditTarget(null);
                          setFrameEditInput('');
                        }
                      });
                  }}
                  onUploadFrame={(target, shotId) => pipe.triggerUpload(target, shotId)}
                  onToggleAssetOnShot={pipe.toggleAssetOnShot}
                  onEditClip={() => {
                    if (!play.selectedShot) return;
                    const instruction = clipEditInput;
                    setClipEditInput('');
                    void pipe.submitClipEdit(play.selectedShot, {
                      instruction,
                      kind: clipEditKind,
                      fromSec: Number.parseFloat(retakeFrom),
                      toSec: Number.parseFloat(retakeTo),
                    });
                  }}
                  onOpenDetail={openDetail}
                  onOpenPromptEditor={setPromptEditor}
                />
              )}

              {railTab === 'refs' && (
                <Refs
                  baseId={baseId}
                  assets={pipe.bibleAssets}
                  selectedShot={play.selectedShot}
                  busyFrames={pipe.busyFrames}
                  assetImageSize={assetImageSize}
                  onToggleAssetOnShot={pipe.toggleAssetOnShot}
                  onOpenAssetModal={setAssetDraft}
                  onDeleteAsset={(id) => void pipe.deleteAsset(id)}
                  onUploadAsset={() => pipe.triggerUpload('asset', undefined, 'character')}
                />
              )}
            </Rail>
          </div>
        </>
      )}

      <MobileNav mobilePane={mobilePane} onFocusPane={focusPane} />

      <Overflow
        open={overflowOpen && hasOverflowActions}
        onClose={() => setOverflowOpen(false)}
        anchorRef={overflowBtnRef}
        quality={quality}
        hasPlan={pipe.hasPlan}
        unsketchedCount={pipe.unsketchedCount}
        sketchEstimate={pipe.sketchEstimate}
        readyCount={pipe.readyCount}
        remainingRenderCount={pipe.remainingRenderCount}
        hasAssembledMaster={pipe.hasAssembledMaster}
        isAssemblyStale={pipe.isAssemblyStale}
        downloadableUrl={pipe.downloadableUrl}
        downloadingKey={pipe.downloadingKey}
        heroCta={pipe.heroCta}
        isPlanningFresh={pipe.isPlanningFresh}
        isSketchingAll={pipe.isSketchingAll}
        isAssembling={pipe.isAssembling}
        busySaving={pipe.busySaving}
        onQualityChange={(q) => void pipe.changeQuality(q)}
        onOpenSketchModal={() => {
          setSketchChoiceMode('half');
          setSketchModalOpen(true);
        }}
        onRenderBatch={handleRenderBatch}
        onOpenUpscale={handleOpenUpscale}
        onDownloadMaster={() => void pipe.downloadMaster()}
        onOpenDiscard={() => setDiscardOpen(true)}
      />

      <DetailModal
        detail={detail}
        thoughtStream={pipe.thoughtStream}
        shots={pipe.shots}
        onClose={closeDetail}
        onEditShot={(shot) => play.selectShot(shot, true)}
      />

      <PromptModal
        draft={promptEditor}
        onChange={(value) => setPromptEditor((prev) => (prev ? { ...prev, value } : null))}
        onClose={() => setPromptEditor(null)}
        onSave={handleSavePromptEditor}
      />

      <AssetModal
        draft={assetDraft}
        busyFrames={pipe.busyFrames}
        onChange={(updater) =>
          setAssetDraft((prev) => {
            const next = updater(prev);
            if (next) setAssetImageSize(next.imageSize);
            return next;
          })
        }
        onClose={() => setAssetDraft(null)}
        onSubmit={(draft) => {
          void pipe.submitAssetDraft(draft).then((ok) => {
            if (ok) setAssetDraft(null);
          });
        }}
        onUpload={(role, label) => pipe.triggerUpload('asset', undefined, role, label)}
      />

      <ConceptsModal
        isOpen={conceptsModalOpen && pipe.hasPendingConcepts}
        onClose={() => setConceptsModalOpen(false)}
        board={pipe.wip?.concepts}
        score={pipe.score}
        selectedConceptId={selectedConceptId}
        onSelectConcept={setSelectedConceptId}
        followUp={conceptFollowUp}
        onFollowUpChange={setConceptFollowUp}
        editScope={conceptEditScope}
        onEditScopeChange={setConceptEditScope}
        styleCount={conceptsStyleSummary.count}
        styleLabel={conceptsStyleSummary.label}
        styleFullLabel={conceptsStyleSummary.fullLabel}
        styleDescription={conceptsStyleSummary.description}
        resolveStyleLabel={resolveStyleLabel}
        onOpenStyles={() => openStylesFor(conceptEditScope === 'single' ? 'single-concept' : 'multi')}
        onResetStyle={() => {
          if (conceptEditScope === 'single') setSingleConceptStyle('auto');
          else void pipe.changeStyles([]);
        }}
        isConcepting={pipe.isConcepting}
        busyApproving={pipe.busyApprovingConcept}
        onIterate={(targetScope) => {
          const text = conceptFollowUp;
          setConceptFollowUp('');
          void pipe.iterateConcepts(
            targetScope,
            text,
            selectedConceptId,
            targetScope === 'single' ? singleConceptStyle : undefined,
          );
        }}
        onApprove={(conceptId) => void pipe.approveAndBuildStoryboard(conceptId)}
      />

      <SketchModal
        isOpen={sketchModalOpen && pipe.hasPlan && pipe.unsketchedCount > 0}
        onClose={() => {
          setSketchModalOpen(false);
          if (pipe.wip?.sketchPromptPending) void pipe.sketchSection(undefined, 'none');
        }}
        estimate={pipe.sketchEstimate}
        choice={sketchChoiceMode}
        onChoiceChange={setSketchChoiceMode}
        isSketchingAll={pipe.isSketchingAll}
        onConfirm={(chosen) => {
          setSketchModalOpen(false);
          void pipe.sketchSection(undefined, chosen);
        }}
      />

      <UpscaleModal
        mode={upscaleDialog}
        masterResolution={pipe.wip?.masterResolution}
        quality={quality}
        choice={upscaleChoice}
        assembleNote={assembleNote}
        onChoiceChange={setUpscaleChoice}
        onAssembleNoteChange={setAssembleNote}
        onClose={() => setUpscaleDialog(null)}
        onConfirm={handleConfirmUpscale}
      />

      <DiscardDialog
        isOpen={discardOpen}
        songTitle={pipe.song.title}
        busy={pipe.busySaving}
        onClose={() => setDiscardOpen(false)}
        onConfirm={() => {
          setDiscardOpen(false);
          void pipe.discard();
        }}
      />

      <CinemaModal
        isOpen={cinemaOpen}
        onClose={() => setCinemaOpen(false)}
        song={pipe.song}
        selectedShot={play.selectedShot}
        stageShot={play.stageShot}
        stageView={play.stageView}
        playing={play.playing}
        loop={play.loop}
        displayTime={play.displayTime}
        durationSec={play.durationSec}
        isNativeFullscreen={play.isNativeFullscreen}
        cinemaShellRef={play.cinemaShellRef}
        cinemaSlotARef={play.cinemaSlotARef}
        cinemaSlotBRef={play.cinemaSlotBRef}
        cinemaPlayheadRef={play.cinemaPlayheadRef}
        onToggleNativeFullscreen={() => void play.toggleNativeFullscreen()}
        onTogglePlay={play.togglePlay}
        onStop={play.stop}
        onReturnToZero={play.returnToZero}
        onToggleLoop={play.toggleLoop}
        onScrubSeek={play.scrubSeek}
      />

      <Shortcuts
        isOpen={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        groups={VIDEO_SHORTCUT_GROUPS}
      />

      <StylesModal
        isOpen={stylesModalOpen}
        onClose={() => setStylesModalOpen(false)}
        values={modalStyleValues}
        maxSelect={modalMaxSelect}
        onChange={handleStylesModalChange}
      />
    </div>
  );
};

export default Video;
