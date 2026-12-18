import React, { useEffect, useMemo, useRef, useState } from 'react';
import { History, Maximize2, MoreHorizontal, SlidersHorizontal, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { useDawStore } from '@/lib/daw/store';
import { updateScopedDeviceParams } from '@/lib/daw/store/scope';
import { readScopedDevice } from '@/lib/daw/window';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import {
  DEFAULT_SPATIAL,
  type WorkbenchTab,
} from '@/lib/daw/types';
import { formatTrackBadgeCode } from '@/lib/daw/palette';
import { getScaleAndChordReference } from '@/lib/daw/strudel/parse';
import { useMobile } from '@/hooks/use-viewport';
import { prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { Blobs } from './blobs';
import {
  ensureMasterChainDevices,
  getMasterEqDevice,
  getMasterLimiterDevice,
  syncMasterChainBypass,
} from './chain';
import { ClipLauncher } from './clips';
import { Strudel } from './code';
import { ControlRoom } from './control';
import { MaskingEqView } from './devices';
import { Drums } from './drums';
import { HistoryPanel } from './history';
import { Keys } from './keys';
import { FullMasterSheet, Master } from './master';
import { Mixer } from './mixer';
import type { ManualToolId } from './preview';
import { Rack } from './rack';
import { Sampler, type SamplerVoiceCapture } from './sampler';
import { SpatialStage, readOrbitHzFromTrack, syncTrackOrbitPlugin } from './spatial';

export type { ManualToolId, SamplerVoiceCapture };
export type ManualToolTab = ManualToolId;
export type ActiveTool = ManualToolId | 'studio' | null;

export interface ToolboxProps {
  activeTool?: ActiveTool;
  onSelectTool?: (tool: ActiveTool) => void;
  selectedTrackId?: string;
  onSelectTrack?: (trackId: string) => void;
  onCaptureVoice?: (payload: SamplerVoiceCapture) => void;
  onMobileFocus?: () => void;
  className?: string;
}

type ConsoleTab = 'mix' | 'eq' | 'fx' | 'instr' | 'mst' | 'history';

const QUANT_OPTIONS = [1, 2, 0] as const;

export const Toolbox: React.FC<ToolboxProps> = ({
  activeTool,
  onSelectTool,
  selectedTrackId: propSelectedTrackId,
  onSelectTrack,
  onCaptureVoice,
  onMobileFocus,
  className = '',
}) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const storeSelectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const takes = useDawStore((s) => s.takes);
  const commits = useDawStore((s) => s.commits);
  const activeWorkbenchTab = useDawStore((s) => s.activeWorkbenchTab);
  const setActiveWorkbenchTab = useDawStore((s) => s.setActiveWorkbenchTab);
  const matchTargetLufs = useDawStore((s) => s.matchTargetLufs);
  const mixerRoutingOpen = useDawStore((s) => s.mixerRoutingOpen);
  const setMixerRoutingOpen = useDawStore((s) => s.setMixerRoutingOpen);
  const dimSolo = useDawStore((s) => s.dimSolo);
  const setDimSolo = useDawStore((s) => s.setDimSolo);
  const clearAllSolos = useDawStore((s) => s.clearAllSolos);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const updateTrackSpatial = useDawStore((s) => s.updateTrackSpatial);
  const keyScale = useDawStore((s) => s.songScore?.key || s.keyScale || 'C minor');
  const pendingModalTool = useDawStore((s) => s.pendingModalTool);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const isMobile = useMobile();

  const selectedTrackId = propSelectedTrackId || storeSelectedTrackId || 'master';
  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) || tracks[0];
  const isMultiTrack = tracks.length >= 2;

  const [scaleLocked, setScaleLocked] = useState<boolean>(true);
  const [quantIdx, setQuantIdx] = useState<number>(0);
  const [focusDeviceId, setFocusDeviceId] = useState<string | null>(null);
  const [masterSubView, setMasterSubView] = useState<'mix' | 'eq' | 'mst'>(isMultiTrack ? 'mix' : 'mst');
  const [mstPane, setMstPane] = useState<'bus' | 'spatial' | 'monitor'>('bus');
  const [showFullMasterSheet, setShowFullMasterSheet] = useState<boolean>(false);
  const [showMobileMoreSheet, setShowMobileMoreSheet] = useState<boolean>(false);
  const [showHistory, setShowHistory] = useState<boolean>(false);
  const [historyTab, setHistoryTab] = useState<'takes' | 'commits'>('takes');
  const [displayTakeId, setDisplayTakeId] = useState<string | null>(null);
  const [selectedCommitId, setSelectedCommitId] = useState<string | null>(null);

  const pdcRef = useRef<HTMLSpanElement | null>(null);
  const mobileLufsRef = useRef<HTMLSpanElement | null>(null);

  // Align default console sub-view when switching between 1-track and multi-track
  useEffect(() => {
    setMasterSubView((prev) => {
      if (isMultiTrack && prev === 'mst') return 'mix';
      return prev;
    });
  }, [isMultiTrack]);

  // Reset modal sheet cleanly when switching viewport mode
  useEffect(() => {
    setShowFullMasterSheet(false);
  }, [isMobile]);

  // Sync activeTool prop changes (e.g. from guide steps or Upper Stage buttons) into tabs
  const prevActiveToolRef = useRef<ActiveTool | undefined>(activeTool);
  const skipToolSyncRef = useRef<boolean>(false);
  useEffect(() => {
    if (activeTool === prevActiveToolRef.current) return;
    prevActiveToolRef.current = activeTool;
    if (skipToolSyncRef.current) {
      skipToolSyncRef.current = false;
      return;
    }
    if (!activeTool || activeTool === 'studio') return;
    if (activeTool === 'history') {
      setShowHistory(true);
      setActiveWorkbenchTab('history');
      return;
    }
    setShowHistory(false);
    if (activeTool === 'mixer') {
      const curTab = useDawStore.getState().activeWorkbenchTab;
      if (curTab !== 'eq' && curTab !== 'bus' && curTab !== 'stage') {
        setActiveWorkbenchTab('master');
        setMasterSubView('mix');
      }
    } else if (activeTool === 'dsp') {
      setActiveWorkbenchTab('fx');
    } else if (activeTool === 'keys' || activeTool === 'drums' || activeTool === 'sample' || activeTool === 'strudel') {
      setActiveWorkbenchTab('instruments');
    }
  }, [activeTool, setActiveWorkbenchTab]);

  // Sync pendingModalTool from Upper Stage + SYNTH / + DRUMS / + SAMPLER actions
  useEffect(() => {
    if (!pendingModalTool) return;
    setShowHistory(false);
    setActiveWorkbenchTab('instruments');
  }, [pendingModalTool, setActiveWorkbenchTab]);

  // Sync external `eq`, `bus`, and `stage` tab selections (e.g. from Command Palette or Spatial shortcut)
  useEffect(() => {
    if (activeTool === 'history' || showHistory) return;
    if (activeWorkbenchTab === 'eq') {
      setShowHistory(false);
      setMasterSubView('eq');
    } else if (activeWorkbenchTab === 'bus') {
      setShowHistory(false);
      setMasterSubView('mst');
      setMstPane('bus');
    } else if (activeWorkbenchTab === 'stage') {
      setShowHistory(false);
      setMasterSubView('mst');
      setMstPane('spatial');
    }
  }, [activeWorkbenchTab, activeTool, showHistory]);

  // Live 120Hz Latency Sync & Mobile LUFS DOM updates (ZERO React re-renders!)
  useEffect(() => {
    const sync = () => {
      const f = dspHost.getTelemetry();
      if (pdcRef.current) {
        pdcRef.current.textContent = `SYNC ${f.pdcMs.toFixed(1)}ms`;
      }
      if (mobileLufsRef.current) {
        const val = f.lufsIntegrated > -69.5 ? f.lufsIntegrated.toFixed(1) : '-∞';
        mobileLufsRef.current.textContent = `${val} LUFS`;
      }
    };
    sync();
    return dspHost.subscribeTelemetry(sync);
  }, []);

  const isHistoryOpen = showHistory || activeWorkbenchTab === 'history';

  const activeConsoleTab: ConsoleTab = useMemo(() => {
    if (isHistoryOpen) return 'history';
    if (activeWorkbenchTab === 'fx') return 'fx';
    if (activeWorkbenchTab === 'instruments') return 'instr';
    if (activeWorkbenchTab === 'eq') return 'eq';
    if (activeWorkbenchTab === 'bus' || activeWorkbenchTab === 'stage') return 'mst';
    return masterSubView;
  }, [isHistoryOpen, activeWorkbenchTab, masterSubView]);

  const guideView = { showHistory: isHistoryOpen, historyTab, selectedCommitId, displayTakeId };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;

  useGuideOwner({
    id: 'toolbox',
    scope: songId ?? 'loading',
    handles: (step) => ['E5', 'T3', 'H3'].includes(step.id),
    prepare: ({ step, bind }) => {
      const takeId = bind('take', takes.find((take) => take.id === selectedTrackId)?.id ?? takes[0]?.id);
      const commitId = bind('snapshot', selectedCommitId ?? commits[0]?.id);
      const result = prepareViews(
        guideView,
        () => guideViewRef.current,
        {
          showHistory: (next: boolean) => {
            setShowHistory(next);
            if (next) {
              setActiveWorkbenchTab('history');
            } else if (activeWorkbenchTab === 'history') {
              setActiveWorkbenchTab('master');
              setMasterSubView('mix');
            }
          },
          historyTab: setHistoryTab,
          selectedCommitId: setSelectedCommitId,
          displayTakeId: setDisplayTakeId,
        },
        {
          showHistory: step.id === 'T3' || step.id === 'H3',
          ...(step.id === 'T3'
            ? { historyTab: 'takes' as const, displayTakeId: takeId ?? null }
            : step.id === 'H3'
              ? { historyTab: 'commits' as const, selectedCommitId: commitId ?? null }
              : {}),
        },
      );
      if (step.id === 'T3' && !takeId) {
        return { ...result, target: 'history.takes-empty', description: 'Generated takes appear here when they finish.' };
      }
      if (step.id === 'H3' && !commitId) {
        return { ...result, target: 'history.snapshots-empty', description: 'Saved snapshots appear here.' };
      }
      return {
        ...result,
        entity: step.id === 'T3' ? takeId : step.id === 'H3' ? commitId : undefined,
        focus: step.id === 'H3' ? '[data-guide="history.restore"]' : undefined,
      };
    },
  });

  const selectConsoleTab = (tab: ConsoleTab) => {
    setShowHistory(tab === 'history');
    skipToolSyncRef.current = tab === 'eq' || tab === 'mst';
    if (tab === 'mix') {
      setMasterSubView('mix');
      onSelectTool?.('mixer');
      setActiveWorkbenchTab('master');
    } else if (tab === 'eq') {
      setMasterSubView('eq');
      onSelectTool?.('mixer');
      setActiveWorkbenchTab('eq');
    } else if (tab === 'mst') {
      setMasterSubView('mst');
      setMstPane('bus');
      onSelectTool?.('mixer');
      setActiveWorkbenchTab('bus');
    } else if (tab === 'fx') {
      onSelectTool?.('dsp');
      setActiveWorkbenchTab('fx');
    } else if (tab === 'instr') {
      onSelectTool?.('keys');
      setActiveWorkbenchTab('instruments');
    } else if (tab === 'history') {
      onSelectTool?.('history');
      setActiveWorkbenchTab('history');
    }
    onMobileFocus?.();
  };

  const handleSelectWorkbenchTab = (tab: WorkbenchTab) => {
    if (tab === 'master') selectConsoleTab('mix');
    else if (tab === 'fx') selectConsoleTab('fx');
    else if (tab === 'instruments') selectConsoleTab('instr');
    else if (tab === 'stage') {
      setShowHistory(false);
      setMasterSubView('mst');
      setMstPane('spatial');
      setActiveWorkbenchTab('stage');
    } else if (tab === 'history') selectConsoleTab('history');
  };

  const handleSelectTrack = (trackId: string) => {
    setSelectedTrackId(trackId);
    onSelectTrack?.(trackId);
  };

  const handleOpenTrackFx = (trackId: string) => {
    handleSelectTrack(trackId);
    setShowHistory(false);
    setActiveWorkbenchTab('fx');
    onSelectTool?.('dsp');
  };

  const ensureMasterChain = () => {
    const st = useDawStore.getState();
    const ensured = ensureMasterChainDevices(st.tracks);
    if (ensured.changed) {
      useDawStore.setState((s) => ({
        tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
      }));
      dawEngine.updateTrackDevices('master', ensured.devices);
    }
    return ensured;
  };

  const handleMobileMatch = async () => {
    try {
      await dawEngine.init().catch((err) => console.warn('[Toolbox] Mobile LUFS match init failed:', err));
      const res = await dspHost.matchLufs(matchTargetLufs);
      const { limiter } = ensureMasterChain();
      const st = useDawStore.getState();
      const scopedLim = readScopedDevice('master', limiter, st.automationLanes, st.selection, st.duration);
      const curDrive = Number(scopedLim.params?.driveDb ?? 0);
      const nextDrive = Math.max(-6, Math.min(12, Number((curDrive + res.gainDb).toFixed(1))));
      pushHistory();
      updateScopedDeviceParams('master', limiter.id, { driveDb: nextDrive }, {
        enabled: true,
        bypassed: false,
      });
      toast.success(`Matched ${res.targetLufs} LUFS`);
    } catch (err) {
      console.warn('[Toolbox] Mobile LUFS match failed:', err);
      toast.error(sanitizeUiError(err, 'Auto-level match failed'));
    }
  };

  const keyLabel = useMemo(() => {
    const ref = getScaleAndChordReference(keyScale);
    return `${ref.root.toUpperCase()} ${ref.mode === 'minor' ? 'MIN' : 'MAJ'}`;
  }, [keyScale]);

  const activeChannelCount = useMemo(
    () => tracks.filter((t) => t.mounted !== false).length,
    [tracks],
  );
  const hasAnySolo = useMemo(() => tracks.some((t) => t.solo || t.mixer?.solo), [tracks]);
  const quantBars = QUANT_OPTIONS[quantIdx];
  const spatialTrack = selectedTrack ?? tracks[0];
  const spatialState = spatialTrack?.spatial ?? DEFAULT_SPATIAL;
  const isBinaural = Boolean(
    spatialState.enabled && spatialState.mode !== 'stereo' && spatialState.binaural !== false,
  );

  const masterTrack = tracks.find((t) => t.id === 'master');
  const eqDev = getMasterEqDevice(masterTrack);
  const masterLimDev = getMasterLimiterDevice(masterTrack);
  const masterLinearPhase = Boolean(eqDev?.params?.linearPhase);
  const masterChainBypassed = Boolean(
    (masterTrack?.devices?.length ?? 0) > 0 &&
      (eqDev?.bypassed ?? false) &&
      (masterLimDev?.bypassed ?? false),
  );

  const isEqMasterTarget = !selectedTrack || selectedTrack.id === 'master';
  const selectedEqDevice = !isEqMasterTarget
    ? (selectedTrack.devices ?? []).find((d) => d.kind === 'eq') ?? null
    : eqDev ?? null;
  const activeEqLinearPhase = isEqMasterTarget
    ? masterLinearPhase
    : Boolean(
        typeof selectedEqDevice?.params?.linearPhase === 'boolean'
          ? selectedEqDevice.params.linearPhase
          : Number(selectedEqDevice?.params?.linearPhase ?? 0) >= 0.5,
      );
  const handleToggleEqLinearPhase = () => {
    if (isEqMasterTarget) {
      const { eq } = ensureMasterChain();
      updateTrackDevice('master', eq.id, {
        enabled: true,
        bypassed: false,
        params: { ...eq.params, linearPhase: !masterLinearPhase },
      });
      return;
    }
    const dev = selectedEqDevice ?? addTrackDevice(selectedTrack.id, 'eq');
    updateTrackDevice(selectedTrack.id, dev.id, {
      enabled: true,
      bypassed: false,
      params: { ...dev.params, linearPhase: !activeEqLinearPhase },
    });
  };

  const handleToggleMasterBypass = () => {
    const { devices } = ensureMasterChain();
    const nextBypassed = !masterChainBypassed;
    const synced = syncMasterChainBypass(devices, nextBypassed);
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: synced } : t)),
    }));
    dawEngine.updateTrackDevices('master', synced);
  };

  // MOBILE 390x844 & 390x664 GOLD-STANDARD COMPACT MIDDLE CONSOLE (1:1 WITH REFERENCE, PROGRESSIVE DISCOVERY)
  if (isMobile) {
    const isSpatialActive = activeConsoleTab === 'mst' && mstPane === 'spatial';
    const isPrimaryMixActive = isMultiTrack ? activeConsoleTab === 'mix' : activeConsoleTab === 'mst' && !isSpatialActive;
    const isOverflowTabActive =
      activeConsoleTab === 'history' ||
      (isMultiTrack && activeConsoleTab === 'mst' && !isSpatialActive) ||
      (!isMultiTrack && activeConsoleTab === 'mix');

    const selectMobileSpatial = () => {
      setShowHistory(false);
      skipToolSyncRef.current = true;
      setMasterSubView('mst');
      setMstPane('spatial');
      onSelectTool?.('mixer');
      setActiveWorkbenchTab('stage');
      onMobileFocus?.();
    };

    return (
      <section aria-label="Audio Workbench" className={`wb-panel-card is-mobile ${className}`.trim()}>
        <div data-guide="toolbox.overflow" className="wb-m-pill-bar" role="tablist" aria-label="Audio tools">
          <div className="wb-m-pills">
            <button
              type="button"
              role="tab"
              aria-selected={isPrimaryMixActive}
              className={`wb-m-pill ${isPrimaryMixActive ? 'active' : ''}`}
              onClick={() => selectConsoleTab(isMultiTrack ? 'mix' : 'mst')}
            >
              {isMultiTrack ? `MIX ${activeChannelCount}CH` : 'MST'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeConsoleTab === 'eq'}
              className={`wb-m-pill ${activeConsoleTab === 'eq' ? 'active' : ''}`}
              onClick={() => selectConsoleTab('eq')}
            >
              EQ
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeConsoleTab === 'fx'}
              className={`wb-m-pill ${activeConsoleTab === 'fx' ? 'active' : ''}`}
              onClick={() => selectConsoleTab('fx')}
            >
              FX
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeConsoleTab === 'instr'}
              className={`wb-m-pill ${activeConsoleTab === 'instr' ? 'active' : ''}`}
              onClick={() => selectConsoleTab('instr')}
            >
              INSTR
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isSpatialActive}
              className={`wb-m-pill ${isSpatialActive ? 'active' : ''}`}
              onClick={selectMobileSpatial}
            >
              3D
            </button>
            <button
              type="button"
              className={`wb-m-pill wb-m-more-btn ${isOverflowTabActive ? 'active' : ''}`}
              aria-label="More console tools"
              aria-expanded={showMobileMoreSheet}
              onClick={() => setShowMobileMoreSheet(true)}
            >
              <MoreHorizontal size={13} />
            </button>
          </div>

          <button
            type="button"
            className="wb-m-match-pill"
            aria-label={`Match ${matchTargetLufs} LUFS`}
            onClick={() => void handleMobileMatch()}
          >
            <Zap size={10} />
            <span>MATCH {matchTargetLufs}</span>
          </button>
        </div>

        <div className="wb-m-body">
          {activeConsoleTab === 'history' ? (
            <HistoryPanel
              selectedTrackId={selectedTrackId}
              onSelectTrack={handleSelectTrack}
              historyTab={historyTab}
              onTabChange={setHistoryTab}
              displayTakeId={displayTakeId}
              selectedCommitId={selectedCommitId}
              onSelectCommitId={setSelectedCommitId}
            />
          ) : activeConsoleTab === 'mix' ? (
            <Mixer
              mobile
              onSelectTrack={handleSelectTrack}
              onOpenTrackFx={handleOpenTrackFx}
            />
          ) : activeConsoleTab === 'eq' ? (
            <MaskingEqView trackId={selectedTrackId} mobile />
          ) : activeConsoleTab === 'fx' ? (
            <Rack
              mobile
              track={selectedTrack}
              active
              focusDeviceId={focusDeviceId}
              onClearFocusDevice={() => setFocusDeviceId(null)}
              onSelectTrack={handleSelectTrack}
              onOpenStage={selectMobileSpatial}
            />
          ) : activeConsoleTab === 'instr' ? (
            <div className="wb-m-instr-wrap">
              <div className="wb-m-instr-stage" role="list" aria-label="Instruments">
                <Keys
                  track={selectedTrack}
                  scaleLocked={scaleLocked}
                  onToggleScaleLock={() => setScaleLocked((v) => !v)}
                />
                <Drums track={selectedTrack} />
                <Sampler
                  track={selectedTrack}
                  active
                  onImportComplete={() => selectConsoleTab('fx')}
                  onCaptureVoice={onCaptureVoice}
                />
                <Blobs track={selectedTrack} mobile />
                <Strudel track={selectedTrack} active />
              </div>
            </div>
          ) : isSpatialActive ? (
            <div className="wb-mobile-spatial-pane">
              <SpatialStage compact onSelectTrack={handleSelectTrack} />
            </div>
          ) : mstPane === 'monitor' ? (
            <ControlRoom mobile />
          ) : (
            <Master
              mobile
              lufsRef={mobileLufsRef}
              matchTargetLufs={matchTargetLufs}
              onMatchLufs={handleMobileMatch}
              onSelectTrack={handleSelectTrack}
              onOpenFullMaster={() => setShowFullMasterSheet(true)}
            />
          )}
        </div>

        <Modal
          isOpen={showMobileMoreSheet}
          onClose={() => setShowMobileMoreSheet(false)}
          title="CONSOLE TOOLS"
          size="sm"
        >
          <div className="wb-m-sheet-grid">
            <button
              type="button"
              className={`wb-m-sheet-btn ${activeConsoleTab === 'mst' && !isSpatialActive ? 'is-active' : ''}`}
              onClick={() => {
                setShowMobileMoreSheet(false);
                selectConsoleTab('mst');
              }}
            >
              <SlidersHorizontal size={14} />
              <span>Master Bus (8-EQ · Comp · Limiter)</span>
            </button>
            {!isMultiTrack && (
              <button
                type="button"
                className={`wb-m-sheet-btn ${activeConsoleTab === 'mix' ? 'is-active' : ''}`}
                onClick={() => {
                  setShowMobileMoreSheet(false);
                  selectConsoleTab('mix');
                }}
              >
                <SlidersHorizontal size={14} />
                <span>Channel Fader</span>
              </button>
            )}
            <button
              type="button"
              className={`wb-m-sheet-btn ${activeConsoleTab === 'mst' && mstPane === 'monitor' ? 'is-active' : ''}`}
              onClick={() => {
                setShowMobileMoreSheet(false);
                setShowHistory(false);
                setMasterSubView('mst');
                setMstPane('monitor');
                setActiveWorkbenchTab('master');
                onMobileFocus?.();
              }}
            >
              <SlidersHorizontal size={14} />
              <span>Control Room Monitor &amp; Ref A/B</span>
            </button>
            <button
              type="button"
              className={`wb-m-sheet-btn ${activeConsoleTab === 'history' ? 'is-active' : ''}`}
              onClick={() => {
                setShowMobileMoreSheet(false);
                selectConsoleTab('history');
              }}
            >
              <History size={14} />
              <span>Takes & Snapshots ({takes.length} · {commits.length})</span>
            </button>
            <button
              type="button"
              className={`wb-m-sheet-btn ${mixerRoutingOpen ? 'is-active' : ''}`}
              onClick={() => {
                setShowMobileMoreSheet(false);
                selectConsoleTab('mix');
                setMixerRoutingOpen(true);
              }}
            >
              <SlidersHorizontal size={14} />
              <span>Channel Routing, Pan, HPF & Aux FX</span>
            </button>
            <button
              type="button"
              className={`wb-m-sheet-btn ${dimSolo ? 'is-active' : ''}`}
              onClick={() => {
                setDimSolo(!dimSolo);
                setShowMobileMoreSheet(false);
              }}
            >
              <Zap size={14} />
              <span>Dim Solo (-12 dB): {dimSolo ? 'ON' : 'OFF'}</span>
            </button>
            <button
              type="button"
              className="wb-m-sheet-btn"
              onClick={() => {
                setShowMobileMoreSheet(false);
                setShowFullMasterSheet(true);
              }}
            >
              <Maximize2 size={14} />
              <span>Full Master Console</span>
            </button>
          </div>
        </Modal>

        <FullMasterSheet
          isOpen={showFullMasterSheet}
          onClose={() => setShowFullMasterSheet(false)}
        />
      </section>
    );
  }

  // DESKTOP 63% LEFT TWIN WORKBENCH (MIX | EQ | FX | INSTR | MST | HISTORY)
  return (
    <section aria-label="Audio Workbench" className={`wb-panel-card ${className}`.trim()}>
      {/* TOP WORKBENCH SWITCHER BAR */}
      <div className="wb-tabs">
        <div data-guide="toolbox.overflow" className="wb-tab-group" role="tablist" aria-label="Workbench tabs">
          <Tooltip
            title="Channel Mixer"
            description="Channel faders, pan, HPF, routing, group buses, aux returns, and compact master bus"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeConsoleTab === 'mix'}
              className={`wb-tab ${activeConsoleTab === 'mix' ? 'active' : ''}`}
              onClick={() => selectConsoleTab('mix')}
            >
              <span className="wb-tab-full">MIX</span>
              <span className="wb-tab-short">MIX</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Cross-Track Masking EQ"
            description="8-band dynamic M/S EQ with live cross-track masking overlay and 1-click dynamic carve"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeConsoleTab === 'eq'}
              className={`wb-tab ${activeConsoleTab === 'eq' ? 'active' : ''}`}
              onClick={() => selectConsoleTab('eq')}
            >
              <span className="wb-tab-full">EQ</span>
              <span className="wb-tab-short">EQ</span>
            </button>
          </Tooltip>

          <Tooltip
            title="FX Chain & Plugin Shelf"
            description="Insert, reorder, and MIDI-learn effects and studio plugins on any track"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeConsoleTab === 'fx'}
              className={`wb-tab ${activeConsoleTab === 'fx' ? 'active' : ''}`}
              onClick={() => selectConsoleTab('fx')}
            >
              <span className="wb-tab-full">FX</span>
              <span className="wb-tab-short">FX</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Instruments"
            description="Keys piano roll, Drum sequencer, Multi-Zone Sampler, and Pattern Code"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeConsoleTab === 'instr'}
              className={`wb-tab ${activeConsoleTab === 'instr' ? 'active' : ''}`}
              onClick={() => selectConsoleTab('instr')}
            >
              <span className="wb-tab-full">INSTR</span>
              <span className="wb-tab-short">INST</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Master Bus & 3D Spatial"
            description="Single-source 8-band Master EQ, Serial Comp, Clipper, Limiter, and 3D Spatial stage"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeConsoleTab === 'mst'}
              className={`wb-tab ${activeConsoleTab === 'mst' ? 'active' : ''}`}
              onClick={() => selectConsoleTab('mst')}
            >
              <span className="wb-tab-full">MST</span>
              <span className="wb-tab-short">MST</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Takes & Snapshots History"
            description="Audition, mount, or restore recorded takes and session snapshots"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeConsoleTab === 'history'}
              className={`wb-tab ${activeConsoleTab === 'history' ? 'active' : ''}`}
              onClick={() => selectConsoleTab('history')}
            >
              <History size={11} />
              <span className="wb-tab-full">HISTORY</span>
              <span className="wb-tab-short">HIST</span>
            </button>
          </Tooltip>
        </div>

        {/* CONTEXTUAL RIGHT-SIDE STATUS & CONTROLS PER ACTIVE TAB (ZERO DUPLICATE A/B) */}
        <div className="wb-meta">
          {activeConsoleTab === 'history' ? (
            <span className="is-cyan">
              {takes.length} TKS · {commits.length} SNAPS
            </span>
          ) : activeConsoleTab === 'mix' ? (
            <>
              <Tooltip
                title="Channel Routing, Group Buses & Aux Returns"
                description="Reveal Sends A/B, Output Bus, Group Buses 1–4, Trim, Width, Polarity, Mono, Sidechain, and Aux FX Inspector"
              >
                <button
                  type="button"
                  className={`wb-btn-xs ${mixerRoutingOpen ? 'is-cyan' : ''}`}
                  aria-expanded={mixerRoutingOpen}
                  onClick={() => setMixerRoutingOpen(!mixerRoutingOpen)}
                >
                  ROUTING {mixerRoutingOpen ? '▴' : '▾'}
                </button>
              </Tooltip>
              <Tooltip
                title="Dim Solo"
                description={
                  hasAnySolo
                    ? 'Active: dimming non-solo tracks by -12 dB'
                    : 'When a track is soloed, dim other tracks by -12 dB instead of hard-muting'
                }
              >
                <button
                  type="button"
                  className={`wb-btn-xs ${dimSolo ? (hasAnySolo ? 'is-amber' : 'is-cyan') : ''}`}
                  aria-pressed={dimSolo}
                  onClick={() => setDimSolo(!dimSolo)}
                >
                  DIM SOLO{dimSolo && hasAnySolo ? ' ●' : ''}
                </button>
              </Tooltip>
              <span className="is-cyan wb-meta-ch">{activeChannelCount} CH</span>
              <Tooltip
                title="Clear All Solos"
                description={hasAnySolo ? 'Un-solo every channel to hear the full mix' : 'No channels are currently soloed'}
                className="wb-tip"
              >
                <button
                  type="button"
                  className={`wb-btn-xs ${hasAnySolo ? 'is-amber' : ''}`}
                  disabled={!hasAnySolo}
                  onClick={clearAllSolos}
                >
                  CLR S
                </button>
              </Tooltip>
              <Tooltip
                title="Full Master Bus Sheet"
                description="Open 8-band M/S dynamic EQ, clipper, true-peak limiter, goniometer, and dither"
              >
                <button
                  type="button"
                  className="wb-btn-xs is-green"
                  onClick={() => setShowFullMasterSheet(true)}
                >
                  <Maximize2 size={10} />
                  <span>FULL MASTER ↗</span>
                </button>
              </Tooltip>
            </>
          ) : activeConsoleTab === 'eq' ? (
            <>
              <span className="is-cyan">
                {selectedTrack ? formatTrackBadgeCode(selectedTrack) : 'MST'} · 8-BAND DYN M/S
              </span>
              <Tooltip
                title={activeEqLinearPhase ? 'Linear-Phase EQ' : 'Minimum-Phase EQ'}
                description="Switch between zero-latency minimum phase and latency-synced linear phase"
              >
                <button
                  type="button"
                  className={`wb-meta-link ${activeEqLinearPhase ? 'is-green' : ''}`}
                  aria-pressed={activeEqLinearPhase}
                  onClick={handleToggleEqLinearPhase}
                >
                  {activeEqLinearPhase ? '● LINEAR' : '○ MIN'}
                </button>
              </Tooltip>
              <span ref={pdcRef} className="wb-meta-pdc">SYNC 0.0ms</span>
            </>
          ) : activeConsoleTab === 'mst' ? (
            <>
              <div className="wb-mst-seg-pill" role="group" aria-label="Master sub-view">
                <button
                  type="button"
                  className={`wb-btn-xs ${mstPane === 'bus' ? 'is-green' : ''}`}
                  aria-pressed={mstPane === 'bus'}
                  onClick={() => {
                    setMstPane('bus');
                    setActiveWorkbenchTab('master');
                  }}
                >
                  CHAIN
                </button>
                <button
                  type="button"
                  className={`wb-btn-xs ${mstPane === 'spatial' ? 'is-cyan' : ''}`}
                  aria-pressed={mstPane === 'spatial'}
                  onClick={() => {
                    setMstPane('spatial');
                    setActiveWorkbenchTab('stage');
                  }}
                >
                  SPATIAL
                </button>
                <button
                  type="button"
                  className={`wb-btn-xs ${mstPane === 'monitor' ? 'is-amber' : ''}`}
                  aria-pressed={mstPane === 'monitor'}
                  onClick={() => {
                    setMstPane('monitor');
                    setActiveWorkbenchTab('master');
                  }}
                >
                  MONITOR
                </button>
              </div>

              {mstPane === 'spatial' ? (
                <Tooltip
                  title={isBinaural ? '3D Spatial Mode' : 'Stereo Spatial Mode'}
                  description="Toggle headphone 3D spatial audio for the selected track"
                >
                  <button
                    type="button"
                    className={`wb-meta-link ${isBinaural ? 'is-cyan' : ''}`}
                    aria-pressed={isBinaural}
                    onClick={() => {
                      if (!spatialTrack) return;
                      const nextEnabled = !isBinaural;
                      const nextPartial = {
                        enabled: nextEnabled,
                        binaural: nextEnabled,
                        mode: (nextEnabled ? 'binaural' : 'stereo') as 'binaural' | 'stereo',
                      };
                      const nextSpatial = {
                        ...DEFAULT_SPATIAL,
                        ...spatialTrack.spatial,
                        ...nextPartial,
                        orbitKeyframes: spatialTrack.spatial?.orbitKeyframes ?? [],
                      };
                      updateTrackSpatial(spatialTrack.id, nextPartial);
                      syncTrackOrbitPlugin(
                        spatialTrack,
                        nextSpatial,
                        readOrbitHzFromTrack(spatialTrack),
                        updateTrackDevice,
                        { persistDevice: true },
                      );
                    }}
                  >
                    ● {isBinaural ? '3D SPATIAL' : 'SPEAKERS'}
                  </button>
                </Tooltip>
              ) : mstPane === 'monitor' ? (
                <span className="is-cyan">CONTROL ROOM</span>
              ) : (
                <>
                  <button
                    type="button"
                    className={`wb-meta-link ${masterLinearPhase ? 'is-green' : ''}`}
                    aria-pressed={masterLinearPhase}
                    onClick={() => {
                      const { eq } = ensureMasterChain();
                      updateTrackDevice('master', eq.id, {
                        enabled: true,
                        bypassed: false,
                        params: { ...eq.params, linearPhase: !masterLinearPhase },
                      });
                    }}
                  >
                    {masterLinearPhase ? '● LINEAR' : '○ MIN'}
                  </button>
                  <span ref={pdcRef} className="wb-meta-pdc">SYNC 0.0ms</span>
                  <Tooltip
                    title={masterChainBypassed ? 'Enable Master Bus' : 'Bypass Master Bus'}
                    description="Toggle master EQ and limiter processing"
                  >
                    <button
                      type="button"
                      className={`wb-btn-xs ${masterChainBypassed ? 'is-amber' : ''}`}
                      aria-pressed={masterChainBypassed}
                      onClick={handleToggleMasterBypass}
                    >
                      BYP
                    </button>
                  </Tooltip>
                </>
              )}
            </>
          ) : activeConsoleTab === 'fx' ? (
            <span className="is-cyan">
              {selectedTrack ? formatTrackBadgeCode(selectedTrack) : 'MST'} ·{' '}
              {(() => {
                const devs = selectedTrack?.devices ?? [];
                const activeCnt = devs.filter((d) => d.enabled && !d.bypassed).length;
                return activeCnt === devs.length ? `${activeCnt} FX` : `${activeCnt}/${devs.length} FX`;
              })()}
            </span>
          ) : (
            <Tooltip
              title={scaleLocked ? `Scale Lock On (${keyLabel})` : `Scale Lock Off (${keyLabel})`}
              description="Highlight in-key notes in the Keys piano roll"
            >
              <button
                type="button"
                className={`wb-btn-xs ${scaleLocked ? 'is-green' : ''}`}
                aria-pressed={scaleLocked}
                onClick={() => setScaleLocked((v) => !v)}
              >
                {keyLabel}
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* WORKBENCH BODY */}
      <div className="wb-body">
        {activeConsoleTab === 'history' ? (
          <HistoryPanel
            selectedTrackId={selectedTrackId}
            onSelectTrack={handleSelectTrack}
            historyTab={historyTab}
            onTabChange={setHistoryTab}
            displayTakeId={displayTakeId}
            selectedCommitId={selectedCommitId}
            onSelectCommitId={setSelectedCommitId}
          />
        ) : activeConsoleTab === 'mix' ? (
          <Mixer
            onSelectTrack={handleSelectTrack}
            onOpenTrackFx={handleOpenTrackFx}
          />
        ) : activeConsoleTab === 'eq' ? (
          <MaskingEqView trackId={selectedTrackId} />
        ) : activeConsoleTab === 'fx' ? (
          <Rack
            track={selectedTrack}
            active
            focusDeviceId={focusDeviceId}
            onClearFocusDevice={() => setFocusDeviceId(null)}
            onSelectTrack={handleSelectTrack}
            onOpenStage={() => handleSelectWorkbenchTab('stage')}
          />
        ) : activeConsoleTab === 'instr' ? (
          <div className="wb-inst-list">
            <Keys
              track={selectedTrack}
              scaleLocked={scaleLocked}
              onToggleScaleLock={() => setScaleLocked((v) => !v)}
            />
            <Drums track={selectedTrack} />
            <Sampler
              track={selectedTrack}
              active
              onImportComplete={() => selectConsoleTab('fx')}
              onCaptureVoice={onCaptureVoice}
            />
            <Blobs track={selectedTrack} />
            <Strudel track={selectedTrack} active />
          </div>
        ) : mstPane === 'spatial' ? (
          <div className="wb-stage-split">
            <SpatialStage onSelectTrack={handleSelectTrack} />
            <ClipLauncher
              quantBars={quantBars}
              onCycleQuant={() => setQuantIdx((i) => (i + 1) % QUANT_OPTIONS.length)}
            />
          </div>
        ) : mstPane === 'monitor' ? (
          <ControlRoom />
        ) : (
          <Master
            onOpenFullMaster={() => setShowFullMasterSheet(true)}
          />
        )}
      </div>

      <FullMasterSheet
        isOpen={showFullMasterSheet}
        onClose={() => setShowFullMasterSheet(false)}
      />
    </section>
  );
};
