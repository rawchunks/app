import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Zap } from 'lucide-react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import {
  DEFAULT_SPATIAL,
  type DeviceKind,
  type WorkbenchTab,
} from '@/lib/daw/types';
import { formatTrackBadgeCode } from '@/lib/daw/palette';
import { getScaleAndChordReference } from '@/lib/daw/strudel/parse';
import { useMobile } from '@/hooks/use-viewport';
import { prepareViews, useGuideOwner } from '@/components/guide/owners';
import { ClipLauncher } from './clips';
import { Strudel } from './code';
import { Drums } from './drums';
import { HistoryPanel } from './history';
import { Keys } from './keys';
import { Master } from './master';
import { Mixer } from './mixer';
import type { ManualToolId } from './preview';
import { Rack } from './rack';
import { Sampler } from './sampler';
import { SpatialStage } from './spatial';

export type { ManualToolId };
export type ManualToolTab = ManualToolId;
export type ActiveTool = ManualToolId | 'studio' | null;

export interface ToolboxProps {
  activeTool?: ActiveTool;
  onSelectTool?: (tool: ActiveTool) => void;
  selectedTrackId?: string;
  onSelectTrack?: (trackId: string) => void;
  onMobileFocus?: () => void;
  className?: string;
}

type MobileTab = 'mix' | 'eq' | 'fx' | 'instr' | 'stage';

const QUANT_OPTIONS = [1, 2, 0] as const;

export const Toolbox: React.FC<ToolboxProps> = ({
  activeTool,
  onSelectTool,
  selectedTrackId: propSelectedTrackId,
  onSelectTrack,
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
  const masterEq = useDawStore((s) => s.masterEq);
  const updateMasterEq = useDawStore((s) => s.updateMasterEq);
  const matchTargetLufs = useDawStore((s) => s.matchTargetLufs);
  const abCompareOriginal = useDawStore((s) => s.abCompareOriginal);
  const toggleAbCompare = useDawStore((s) => s.toggleAbCompare);
  const clearAllSolos = useDawStore((s) => s.clearAllSolos);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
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
  const [mobileTab, setMobileTab] = useState<MobileTab>(isMultiTrack ? 'mix' : 'eq');
  const [showHistory, setShowHistory] = useState<boolean>(false);
  const [historyTab, setHistoryTab] = useState<'takes' | 'commits'>('takes');
  const [displayTakeId, setDisplayTakeId] = useState<string | null>(null);
  const [selectedCommitId, setSelectedCommitId] = useState<string | null>(null);

  const pdcRef = useRef<HTMLSpanElement | null>(null);
  const mobileLufsRef = useRef<HTMLSpanElement | null>(null);

  // Keep mobile default tab aligned when switching between 1-track and multi-track
  useEffect(() => {
    setMobileTab((prev) => {
      if (!isMultiTrack && prev === 'mix') return 'eq';
      if (isMultiTrack && prev === 'eq') return 'mix';
      return prev;
    });
  }, [isMultiTrack]);

  // Sync legacy activeTool prop changes (e.g. from guide steps or Upper Stage buttons) into Concept 1 tabs
  const prevActiveToolRef = useRef<ActiveTool | undefined>(activeTool);
  useEffect(() => {
    if (activeTool === prevActiveToolRef.current) return;
    prevActiveToolRef.current = activeTool;
    if (!activeTool || activeTool === 'studio') return;
    if (activeTool === 'history') {
      setShowHistory(true);
      return;
    }
    setShowHistory(false);
    if (activeTool === 'mixer') {
      setActiveWorkbenchTab('master');
      setMobileTab(isMultiTrack ? 'mix' : 'eq');
    } else if (activeTool === 'dsp') {
      setActiveWorkbenchTab('fx');
      setMobileTab('fx');
    } else if (activeTool === 'keys' || activeTool === 'drums' || activeTool === 'sample' || activeTool === 'strudel') {
      setActiveWorkbenchTab('instruments');
      setMobileTab('instr');
    }
  }, [activeTool, isMultiTrack, setActiveWorkbenchTab]);

  // Sync pendingModalTool from Upper Stage + SYNTH / + DRUMS / + SAMPLER actions
  useEffect(() => {
    if (!pendingModalTool) return;
    setShowHistory(false);
    setActiveWorkbenchTab('instruments');
    setMobileTab('instr');
  }, [pendingModalTool, setActiveWorkbenchTab]);

  // Live 120Hz PDC & Mobile LUFS DOM updates (ZERO React re-renders!)
  useEffect(() => {
    const sync = () => {
      const f = dspHost.getTelemetry();
      if (pdcRef.current) {
        pdcRef.current.textContent = `PDC ${f.pdcMs.toFixed(1)}ms`;
      }
      if (mobileLufsRef.current) {
        const val = f.lufsIntegrated > -69.5 ? f.lufsIntegrated.toFixed(1) : '-∞';
        mobileLufsRef.current.textContent = `${val} LUFS`;
      }
    };
    sync();
    return dspHost.subscribeTelemetry(sync);
  }, []);

  const guideView = { showHistory, historyTab, selectedCommitId, displayTakeId };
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
          showHistory: setShowHistory,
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
        return { ...result, target: 'history.takes-empty', description: 'AI edits appear here when they finish.' };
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

  const handleSelectWorkbenchTab = (tab: WorkbenchTab) => {
    setShowHistory(false);
    setActiveWorkbenchTab(tab);
    if (tab === 'master') onSelectTool?.('mixer');
    else if (tab === 'fx') onSelectTool?.('dsp');
    else if (tab === 'instruments') onSelectTool?.('keys');
    onMobileFocus?.();
  };

  const handleSelectTrack = (trackId: string) => {
    setSelectedTrackId(trackId);
    onSelectTrack?.(trackId);
  };

  const handleQuickInsert = (kind: DeviceKind) => {
    const targetId = 'master';
    handleSelectTrack(targetId);
    const created = addTrackDevice(targetId, kind);
    setFocusDeviceId(created.id);
    setShowHistory(false);
    setActiveWorkbenchTab('fx');
    onSelectTool?.('dsp');
  };

  const handleOpenTrackFx = (trackId: string) => {
    handleSelectTrack(trackId);
    setShowHistory(false);
    setActiveWorkbenchTab('fx');
    setMobileTab('fx');
    onSelectTool?.('dsp');
  };

  const handleMobileMatch = async () => {
    try {
      await dawEngine.init().catch(() => {});
      const res = await dspHost.matchLufs(matchTargetLufs);
      const nextDrive = Math.max(-6, Math.min(12, Number((masterEq.driveDb + res.gainDb).toFixed(1))));
      pushHistory();
      updateMasterEq({ driveDb: nextDrive, enabled: true, bypassed: false });
      toast.success(`Matched ${res.targetLufs} LUFS`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Auto-level match failed');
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
  const isBinaural = (spatialTrack?.spatial ?? DEFAULT_SPATIAL).binaural;

  // MOBILE 390x844 SINGLE-PAGE COMPACT DECK
  if (isMobile) {
    return (
      <section aria-label="Audio Workbench" className={`wb-panel-card is-mobile ${className}`.trim()}>
        <div data-guide="toolbox.overflow" className="wb-m-pill-bar" role="tablist" aria-label="Audio tools">
          <div className="wb-m-pills">
            {isMultiTrack ? (
              <>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === 'mix'}
                  className={`wb-m-pill ${mobileTab === 'mix' ? 'active' : ''}`}
                  onClick={() => setMobileTab('mix')}
                >
                  MIX {Math.min(5, activeChannelCount)}CH
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === 'eq'}
                  className={`wb-m-pill ${mobileTab === 'eq' ? 'active' : ''}`}
                  onClick={() => setMobileTab('eq')}
                >
                  EQ
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === 'fx'}
                  className={`wb-m-pill ${mobileTab === 'fx' ? 'active' : ''}`}
                  onClick={() => setMobileTab('fx')}
                >
                  FX
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === 'instr'}
                  className={`wb-m-pill ${mobileTab === 'instr' ? 'active' : ''}`}
                  onClick={() => setMobileTab('instr')}
                >
                  INSTR
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === 'stage'}
                  className={`wb-m-pill ${mobileTab === 'stage' ? 'active' : ''}`}
                  onClick={() => setMobileTab('stage')}
                >
                  3D
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === 'eq'}
                  className={`wb-m-pill ${mobileTab === 'eq' ? 'active' : ''}`}
                  onClick={() => setMobileTab('eq')}
                >
                  EQ
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === 'fx'}
                  className={`wb-m-pill ${mobileTab === 'fx' ? 'active' : ''}`}
                  onClick={() => setMobileTab('fx')}
                >
                  FX
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === 'instr'}
                  className={`wb-m-pill ${mobileTab === 'instr' ? 'active' : ''}`}
                  onClick={() => setMobileTab('instr')}
                >
                  INSTR
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileTab === 'stage'}
                  className={`wb-m-pill ${mobileTab === 'stage' ? 'active' : ''}`}
                  onClick={() => setMobileTab('stage')}
                >
                  3D
                </button>
              </>
            )}
          </div>

          <div className="wb-m-right">
            {!isMultiTrack && (
              <span ref={mobileLufsRef} className="wb-m-lufs">
                -∞ LUFS
              </span>
            )}
            <button type="button" className="wb-btn-xs is-cyan" onClick={() => void handleMobileMatch()}>
              <Zap size={11} />
              <span>{isMultiTrack ? `MATCH ${matchTargetLufs}` : 'MATCH'}</span>
            </button>
          </div>
        </div>

        <div className="wb-m-body">
          {showHistory ? (
            <HistoryPanel
              selectedTrackId={selectedTrackId}
              onSelectTrack={handleSelectTrack}
              historyTab={historyTab}
              onTabChange={setHistoryTab}
              displayTakeId={displayTakeId}
              selectedCommitId={selectedCommitId}
              onSelectCommitId={setSelectedCommitId}
            />
          ) : mobileTab === 'mix' ? (
            <Mixer mobile onSelectTrack={handleSelectTrack} onOpenTrackFx={handleOpenTrackFx} />
          ) : mobileTab === 'eq' ? (
            <Master mobile onQuickInsert={handleQuickInsert} />
          ) : mobileTab === 'fx' ? (
            <Rack
              track={selectedTrack}
              active
              focusDeviceId={focusDeviceId}
              onClearFocusDevice={() => setFocusDeviceId(null)}
              onSelectTrack={handleSelectTrack}
              onOpenStage={() => setMobileTab('stage')}
            />
          ) : mobileTab === 'instr' ? (
            <div className="wb-inst-list is-mobile">
              <Keys
                track={selectedTrack}
                scaleLocked={scaleLocked}
                onToggleScaleLock={() => setScaleLocked((v) => !v)}
              />
              <Drums track={selectedTrack} />
              <Sampler active onImportComplete={() => setMobileTab('fx')} />
              <Strudel track={selectedTrack} active />
            </div>
          ) : (
            <SpatialStage compact onSelectTrack={handleSelectTrack} />
          )}
        </div>
      </section>
    );
  }

  // DESKTOP CONCEPT 1 LEFT TWIN WORKBENCH
  return (
    <section aria-label="Audio Workbench" className={`wb-panel-card ${className}`.trim()}>
      {/* TOP WORKBENCH SWITCHER BAR */}
      <div className="wb-tabs">
        <div data-guide="toolbox.overflow" className="wb-tab-group" role="tablist" aria-label="Workbench tabs">
          <button
            type="button"
            role="tab"
            aria-selected={!showHistory && activeWorkbenchTab === 'master'}
            className={`wb-tab ${!showHistory && activeWorkbenchTab === 'master' ? 'active' : ''}`}
            onClick={() => handleSelectWorkbenchTab('master')}
          >
            ≡ {isMultiTrack ? 'MIX & MASTER' : 'MASTER & EQ'}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={!showHistory && activeWorkbenchTab === 'fx'}
            className={`wb-tab ${!showHistory && activeWorkbenchTab === 'fx' ? 'active' : ''}`}
            onClick={() => handleSelectWorkbenchTab('fx')}
          >
            ⊞ FX CHAIN
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={!showHistory && activeWorkbenchTab === 'instruments'}
            className={`wb-tab ${!showHistory && activeWorkbenchTab === 'instruments' ? 'active' : ''}`}
            onClick={() => handleSelectWorkbenchTab('instruments')}
          >
            ♪ INSTRUMENTS
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={!showHistory && activeWorkbenchTab === 'stage'}
            className={`wb-tab ${!showHistory && activeWorkbenchTab === 'stage' ? 'active' : ''}`}
            onClick={() => handleSelectWorkbenchTab('stage')}
          >
            ◎ 3D &amp; CLIPS
          </button>
        </div>

        {/* CONTEXTUAL RIGHT-SIDE STATUS & CONTROLS PER ACTIVE TAB */}
        <div className="wb-meta">
          {showHistory ? (
            <button type="button" className="wb-btn-xs" onClick={() => setShowHistory(false)}>
              CLOSE HISTORY
            </button>
          ) : activeWorkbenchTab === 'master' && !isMultiTrack ? (
            <>
              <button
                type="button"
                className={`wb-meta-link ${masterEq.linearPhase ? 'is-green' : ''}`}
                aria-pressed={masterEq.linearPhase}
                title="Toggle Linear-Phase Master EQ (latency compensated via PDC)"
                onClick={() => updateMasterEq({ linearPhase: !masterEq.linearPhase })}
              >
                {masterEq.linearPhase ? '● LINEAR PHASE' : '○ MIN PHASE'}
              </button>
              <span ref={pdcRef} className="wb-meta-pdc">PDC 0.0ms</span>
              <button
                type="button"
                className={`wb-btn-xs ${masterEq.bypassed ? 'is-amber' : ''}`}
                aria-pressed={masterEq.bypassed}
                onClick={() => updateMasterEq({ bypassed: !masterEq.bypassed })}
              >
                BYPASS
              </button>
            </>
          ) : activeWorkbenchTab === 'master' && isMultiTrack ? (
            <>
              <span className="is-cyan">{activeChannelCount} CH</span>
              <button
                type="button"
                className={`wb-btn-xs ${hasAnySolo ? 'is-amber' : ''}`}
                disabled={!hasAnySolo}
                onClick={clearAllSolos}
              >
                CLR S
              </button>
              <button
                type="button"
                className={`wb-btn-xs ${abCompareOriginal ? 'is-green' : ''}`}
                aria-pressed={abCompareOriginal}
                onClick={toggleAbCompare}
              >
                A/B MIX
              </button>
            </>
          ) : activeWorkbenchTab === 'fx' ? (
            <>
              <span className="is-cyan">
                {selectedTrack ? formatTrackBadgeCode(selectedTrack) : 'MST'} ·{' '}
                {(selectedTrack?.devices ?? []).length} FX
              </span>
              <button
                type="button"
                className={`wb-btn-xs ${abCompareOriginal ? 'is-green' : ''}`}
                aria-pressed={abCompareOriginal}
                onClick={toggleAbCompare}
              >
                A/B
              </button>
            </>
          ) : activeWorkbenchTab === 'instruments' ? (
            <button
              type="button"
              className={`wb-btn-xs ${scaleLocked ? 'is-green' : ''}`}
              aria-pressed={scaleLocked}
              onClick={() => setScaleLocked((v) => !v)}
            >
              {keyLabel}
            </button>
          ) : (
            <>
              <button
                type="button"
                className={`wb-meta-link ${isBinaural ? 'is-cyan' : ''}`}
                aria-pressed={isBinaural}
                onClick={() =>
                  spatialTrack &&
                  updateTrackSpatial(spatialTrack.id, {
                    enabled: true,
                    binaural: !isBinaural,
                    mode: !isBinaural ? 'binaural' : 'stereo',
                  })
                }
              >
                ● {isBinaural ? 'BINAURAL' : 'STEREO'}
              </button>
              <button
                type="button"
                className="wb-btn-xs"
                onClick={() => setQuantIdx((i) => (i + 1) % QUANT_OPTIONS.length)}
              >
                QUANT {quantBars === 0 ? 'FREE' : `${quantBars} BAR`}
              </button>
            </>
          )}
        </div>
      </div>

      {/* WORKBENCH BODY */}
      <div className="wb-body">
        {showHistory ? (
          <HistoryPanel
            selectedTrackId={selectedTrackId}
            onSelectTrack={handleSelectTrack}
            historyTab={historyTab}
            onTabChange={setHistoryTab}
            displayTakeId={displayTakeId}
            selectedCommitId={selectedCommitId}
            onSelectCommitId={setSelectedCommitId}
          />
        ) : activeWorkbenchTab === 'master' ? (
          isMultiTrack ? (
            <Mixer onSelectTrack={handleSelectTrack} onOpenTrackFx={handleOpenTrackFx} />
          ) : (
            <Master onQuickInsert={handleQuickInsert} />
          )
        ) : activeWorkbenchTab === 'fx' ? (
          <Rack
            track={selectedTrack}
            active
            focusDeviceId={focusDeviceId}
            onClearFocusDevice={() => setFocusDeviceId(null)}
            onSelectTrack={handleSelectTrack}
            onOpenStage={() => handleSelectWorkbenchTab('stage')}
          />
        ) : activeWorkbenchTab === 'instruments' ? (
          <div className="wb-inst-list">
            <Keys
              track={selectedTrack}
              scaleLocked={scaleLocked}
              onToggleScaleLock={() => setScaleLocked((v) => !v)}
            />
            <Drums track={selectedTrack} />
            <Sampler active onImportComplete={() => handleSelectWorkbenchTab('fx')} />
            <Strudel track={selectedTrack} active />
          </div>
        ) : (
          <div className="wb-stage-split">
            <SpatialStage onSelectTrack={handleSelectTrack} />
            <ClipLauncher quantBars={quantBars} />
          </div>
        )}
      </div>
    </section>
  );
};
