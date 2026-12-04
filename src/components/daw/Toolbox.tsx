import { useGuideOwner, prepareViews } from '../guide/owners';
import React, { useState, useEffect, useRef } from 'react';
import {
  useDawStore,
  isTrackMixerModified,
  isTrackFxModified,
  isTrackSynthModified,
  isSectionEditMixerModified,
  isSectionEditFxModified,
} from '../../lib/daw/store';
import { dawEngine } from '../../lib/daw/engine';
import { mounted, preview, taskLabel } from '../../lib/daw/takes';
import { Popover } from '../popover';
import { toast } from 'sonner';
import {
  Sliders,
  Drum,
  Terminal,
  Activity,
  Plus,
  History,
  Trash2,
} from 'lucide-react';
import { Rack } from './rack';
import { Keys, Key } from './keys';
import { Drums } from './drums';
import { Strudel } from './strudel';
import { Sampler } from './sampler';
import { Mixer } from './mixer';
import { Tooltip } from './tooltip';

export type ManualToolId = 'dsp' | 'mixer' | 'keys' | 'drums' | 'strudel' | 'sample' | 'history';
export type ManualToolTab = ManualToolId;
export type ActiveTool = ManualToolId | 'studio' | null;

export interface ToolboxProps {
  activeTool: ActiveTool;
  onSelectTool: (tool: ActiveTool) => void;
  selectedTrackId: string;
  onSelectTrack?: (trackId: string) => void;
  onMobileFocus?: () => void;
}

interface ToolMicroPreviewProps {
  toolId: ManualToolId;
}

const ToolMicroPreview: React.FC<ToolMicroPreviewProps> = ({ toolId }) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const takes = useDawStore((s) => s.takes);
  const commits = useDawStore((s) => s.commits);
  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) || tracks[0];

  if (toolId === 'mixer') {
    const visibleTracks = tracks.slice(0, 5);
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        {visibleTracks.map((t, i) => {
          const x = 6 + i * 13;
          const norm = Math.max(0.28, Math.min(1, (t.volume ?? 0.8) / 1.2));
          const h = Math.round(norm * 18);
          const y = 21 - h;
          return (
            <g key={t.id}>
              <line x1={x + 3} y1={3} x2={x + 3} y2={21} stroke="rgba(255,255,255,0.18)" strokeWidth="1.5" />
              <rect
                x={x}
                y={y}
                width={6}
                height={h}
                rx={1.5}
                fill={t.muted ? 'rgba(255,255,255,0.2)' : t.color || 'var(--primary)'}
                opacity={0.9}
              />
              <rect x={x - 1} y={Math.max(3, y - 1)} width={8} height={2.5} rx={1} fill="#ffffff" />
            </g>
          );
        })}
      </svg>
    );
  }

  if (toolId === 'dsp') {
    const eqLow = selectedTrack?.fx?.eq?.low ?? 0;
    const eqMid = selectedTrack?.fx?.eq?.mid ?? 0;
    const eqHigh = selectedTrack?.fx?.eq?.high ?? 0;
    const y1 = 15 - Math.max(-7, Math.min(7, eqLow * 0.5));
    const y2 = 8 - Math.max(-7, Math.min(7, eqMid * 0.5));
    const y3 = 13 - Math.max(-7, Math.min(7, eqHigh * 0.5));
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        <line x1="2" y1="12" x2="66" y2="12" stroke="rgba(255,255,255,0.18)" strokeDasharray="2 2" strokeWidth="1" />
        <path
          d={`M 3 ${y1} Q 20 ${y1 - 3}, 34 ${y2} T 65 ${y3}`}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <circle cx="14" cy={y1} r="2.5" fill="var(--primary)" />
        <circle cx="34" cy={y2} r="2.5" fill="#ffffff" />
        <circle cx="54" cy={y3} r="2.5" fill="var(--accent)" />
      </svg>
    );
  }

  if (toolId === 'keys') {
    const notes = selectedTrack?.pianoRollNotes?.slice(0, 6) || [];
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        {notes.length > 0 ? (
          notes.map((n, idx) => (
            <rect
              key={`${n.id}-${idx}`}
              x={4 + (idx * 10) % 56}
              y={4 + ((84 - (n.midi || 60)) * 2) % 14}
              width={Math.max(6, Math.min(14, n.duration * 4))}
              height={3.2}
              rx={1.2}
              fill="var(--primary)"
            />
          ))
        ) : (
          <>
            <rect x="5" y="14" width="11" height="3.2" rx="1.2" fill="var(--primary)" />
            <rect x="19" y="9" width="13" height="3.2" rx="1.2" fill="var(--accent)" />
            <rect x="35" y="6" width="10" height="3.2" rx="1.2" fill="var(--primary)" />
            <rect x="48" y="12" width="14" height="3.2" rx="1.2" fill="var(--accent)" />
          </>
        )}
      </svg>
    );
  }

  if (toolId === 'drums') {
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        {[0, 1, 2].map((row) =>
          [0, 1, 2, 3, 4, 5, 6, 7].map((col) => {
            const active = (row === 0 && col % 4 === 0) || (row === 1 && col % 4 === 2) || (row === 2 && col % 2 === 1);
            return (
              <rect
                key={`${row}-${col}`}
                x={4 + col * 7.8}
                y={3.5 + row * 6.2}
                width={5.4}
                height={4.2}
                rx={1}
                fill={active ? (row === 0 ? 'var(--primary)' : 'var(--accent)') : 'rgba(255,255,255,0.12)'}
              />
            );
          }),
        )}
      </svg>
    );
  }

  if (toolId === 'strudel') {
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        <polyline points="5,7 11,12 5,17" fill="none" stroke="var(--primary)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        <line x1="15" y1="16" x2="26" y2="16" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" />
        <rect x="31" y="7" width="32" height="3" rx="1.5" fill="rgba(255,255,255,0.28)" />
        <rect x="31" y="13" width="22" height="3" rx="1.5" fill="var(--primary)" opacity="0.75" />
      </svg>
    );
  }

  if (toolId === 'sample') {
    const bars = [0.3, 0.75, 0.5, 0.95, 0.4, 0.85, 0.6, 0.35, 0.7, 0.45];
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        {bars.map((b, i) => {
          const h = Math.round(b * 16);
          return (
            <rect
              key={i}
              x={5 + i * 5.8}
              y={12 - h / 2}
              width={3.2}
              height={h}
              rx={1}
              fill={i >= 3 && i <= 6 ? 'var(--primary)' : 'rgba(255,255,255,0.35)'}
            />
          );
        })}
        <line x1="21" y1="2" x2="21" y2="22" stroke="#ffffff" strokeWidth="1.2" strokeDasharray="2 1" />
        <line x1="44" y1="2" x2="44" y2="22" stroke="#ffffff" strokeWidth="1.2" strokeDasharray="2 1" />
      </svg>
    );
  }

  // history
  return (
    <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
      <line x1="8" y1="12" x2="60" y2="12" stroke="rgba(255,255,255,0.25)" strokeWidth="1.8" />
      {[14, 30, 46, 58].map((cx, i) => (
        <circle
          key={cx}
          cx={cx}
          cy={12}
          r={i === 2 ? 4 : 3}
          fill={i < takes.length + commits.length ? 'var(--primary)' : 'rgba(255,255,255,0.28)'}
          stroke="#0b0d12"
          strokeWidth="1.2"
        />
      ))}
    </svg>
  );
};

export const Toolbox: React.FC<ToolboxProps> = ({
  activeTool,
  onSelectTool,
  selectedTrackId,
  onSelectTrack,
  onMobileFocus,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const takes = useDawStore((s) => s.takes);
  const commits = useDawStore((s) => s.commits);
  const toggleTake = useDawStore((s) => s.toggleTake);
  const deleteTake = useDawStore((s) => s.deleteTake);
  const auditionId = useDawStore((s) => s.auditionId);

  const resolvedActiveTool: ManualToolId =
    activeTool && activeTool !== 'studio' ? activeTool : 'dsp';

  const [mruTool, setMruTool] = useState<ManualToolId>('mixer');
  const [historyPageSize, setHistoryPageSize] = useState<number>(6);
  const historyPanelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (resolvedActiveTool !== 'history') return;
    const el = historyPanelRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const computePageSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const availH = Math.max(0, rect.height - 38);
      const remH = Math.max(0, availH - 36);
      const foldedRows = Math.max(1, Math.floor(remH / 28));
      const chipW = rect.width <= 420 ? 44 : 112;
      const perRow = Math.max(2, Math.floor(rect.width / chipW));
      const nextSize = Math.max(3, Math.min(16, 1 + foldedRows * perRow));
      setHistoryPageSize((prev) => (prev === nextSize ? prev : nextSize));
    };
    computePageSize();
    const ro = new ResizeObserver(computePageSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [resolvedActiveTool]);
  const prevToolRef = useRef<ManualToolId>(resolvedActiveTool);
  const [isOverflowOpen, setIsOverflowOpen] = useState(false);
  const overflowBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (resolvedActiveTool !== prevToolRef.current) {
      setMruTool(prevToolRef.current);
      prevToolRef.current = resolvedActiveTool;
    }
  }, [resolvedActiveTool]);

  const [historyTab, setHistoryTab] = useState<'takes' | 'commits'>('takes');
  const [historyPage, setHistoryPage] = useState(0);
  const [displayTakeId, setDisplayTakeId] = useState<string | null>(null);
  const [selectedCommitId, setSelectedCommitId] = useState<string | null>(null);

  // Preserve drafts, decoded samples and the selected FX module for this project.
  const [visitedDraftTools, setVisitedDraftTools] = useState<string[]>([]);
  useEffect(() => {
    if (resolvedActiveTool === 'strudel' || resolvedActiveTool === 'sample' || resolvedActiveTool === 'dsp') setVisitedDraftTools(previous => previous.includes(resolvedActiveTool) ? previous : [...previous, resolvedActiveTool]);
  }, [resolvedActiveTool]);

  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) || tracks[0];

  const isMixerDirty = tracks.some((t) => isTrackMixerModified(t)) || sectionEdits.some((e) => isSectionEditMixerModified(e));
  const isDspDirty = tracks.some((t) => isTrackFxModified(t)) || sectionEdits.some((e) => isSectionEditFxModified(e));
  const isKeysDirty = tracks.some((t) => t.type === 'pianoroll' && isTrackSynthModified(t));
  const isDrumsDirty = tracks.some((t) => t.type === 'sequencer' && isTrackSynthModified(t));
  const isStrudelDirty = tracks.some((t) => t.type === 'strudel' && isTrackSynthModified(t));

  const manualTools: Array<{
    id: ManualToolId;
    label: string;
    meta: string;
    desc: string;
    icon: React.ComponentType<{ size?: number }>;
    className: string;
    dirty: boolean;
  }> = [
      { id: 'dsp', label: 'FX', meta: 'SCULPT+EQ', desc: 'Wave-Design, Peak-Sculpt, Parametric EQ, Compression & Spatial FX', icon: Activity, className: 'tab-dsp', dirty: isDspDirty },
      { id: 'mixer', label: 'MIXER', meta: `${tracks.length} CH`, desc: 'Multitrack faders, stereo pan, mute & solo console', icon: Sliders, className: 'tab-mixer', dirty: isMixerDirty },
      { id: 'keys', label: 'KEYS', meta: 'MIDI', desc: 'Polyphonic piano roll MIDI composer & note editor', icon: Key, className: 'tab-keys', dirty: isKeysDirty },
      { id: 'drums', label: 'DRUMS', meta: '16-STEP', desc: '16-step polyphonic drum pattern sequencer', icon: Drum, className: 'tab-drums', dirty: isDrumsDirty },
      { id: 'strudel', label: 'CODE', meta: 'PATTERN', desc: 'Write live patterns or generate playable synth and drum code from text', icon: Terminal, className: 'tab-strudel', dirty: isStrudelDirty },
      { id: 'sample', label: 'SAMPLE', meta: 'AUDIO', desc: 'Import and slice external audio samples into stems', icon: Plus, className: 'tab-sample', dirty: false },
      { id: 'history', label: 'HISTORY', meta: `${takes.length}·${commits.length}`, desc: `Session takes (${takes.length}) and saved snapshots (${commits.length})`, icon: History, className: 'tab-history', dirty: false },
    ];

  const mruToolDef =
    manualTools.find((t) => t.id === mruTool && t.id !== resolvedActiveTool) ||
    manualTools.find((t) => t.id !== resolvedActiveTool) ||
    manualTools[1];

  // Primary 2 quick-access tool icons shown directly in the dock (excluding the active tool & MRU slot so there is zero duplication)
  const dockCandidates = manualTools.filter(
    (t) => t.id !== mruToolDef.id && t.id !== resolvedActiveTool
  );
  const primaryDockTools = dockCandidates.slice(0, 2);
  const overflowDockTools = dockCandidates.slice(2);

  const guideView = { isOverflowOpen, historyTab, selectedCommitId, displayTakeId };
  const guideViewRef = useRef(guideView); guideViewRef.current = guideView;
  useGuideOwner({
    id: 'toolbox', scope: useDawStore.getState().songId ?? 'loading', handles: step => ['E5', 'T3', 'H3'].includes(step.id), prepare: ({ step, bind }) => {
      const takeId = bind('take', takes.find(take => take.id === selectedTrackId)?.id ?? takes[0]?.id);
      const commitId = bind('snapshot', selectedCommitId ?? commits[0]?.id);
      const result = prepareViews(guideView, () => guideViewRef.current, { isOverflowOpen: setIsOverflowOpen, historyTab: setHistoryTab, selectedCommitId: setSelectedCommitId, displayTakeId: setDisplayTakeId },
        { isOverflowOpen: step.id === 'E5', ...(step.id === 'T3' ? { historyTab: 'takes', displayTakeId: takeId ?? null } : step.id === 'H3' ? { historyTab: 'commits', selectedCommitId: commitId ?? null } : {}) });
      if (step.id === 'T3' && !takeId) return { ...result, target: 'history.takes-empty', description: 'AI edits appear here when they finish.' };
      if (step.id === 'H3' && !commitId) return { ...result, target: 'history.snapshots-empty', description: 'Saved snapshots appear here.' };
      return {
        ...result, entity: step.id === 'T3' ? takeId : step.id === 'H3' ? commitId : undefined,
        focus: step.id === 'H3' ? '[data-guide="history.restore"]' : undefined
      };
    }
  });

  const formatTime = (sec: number) => {
    const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const m = Math.floor(safe / 60);
    const s = Math.floor(safe % 60);
    const ms = Math.floor((safe % 1) * 10);
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}.${ms}`;
  };

  const handlePickTool = (id: ManualToolId) => {
    onSelectTool(id);
    setIsOverflowOpen(false);
    if (onMobileFocus) onMobileFocus();
  };

  return (
    <section
      aria-label="Manual Editing Toolbox"
      className="toolbox-bento-card"
    >
      {/* Main Structure: Top = SELECTED TOOL Workspace, Bottom = [MRU - PREVIEW] | [TOOL ICON] x 3 | [+N] */}
      <div className="toolbox-bento-body">
        <div className="toolbox-selected-tool-body">
          {(resolvedActiveTool === 'dsp' || visitedDraftTools.includes('dsp')) && <div hidden={resolvedActiveTool !== 'dsp'} inert={resolvedActiveTool !== 'dsp'}><Rack track={selectedTrack} active={resolvedActiveTool === 'dsp'} /></div>}
          {resolvedActiveTool === 'mixer' && <Mixer />}
          {resolvedActiveTool === 'keys' && <Keys track={selectedTrack} />}
          {resolvedActiveTool === 'drums' && <Drums track={selectedTrack} />}
          {(resolvedActiveTool === 'strudel' || visitedDraftTools.includes('strudel')) && <div hidden={resolvedActiveTool !== 'strudel'} inert={resolvedActiveTool !== 'strudel'}><Strudel track={selectedTrack} active={resolvedActiveTool === 'strudel'} /></div>}
          {(resolvedActiveTool === 'sample' || visitedDraftTools.includes('sample')) && <div hidden={resolvedActiveTool !== 'sample'} inert={resolvedActiveTool !== 'sample'}><Sampler active={resolvedActiveTool === 'sample'} onImportComplete={() => handlePickTool('dsp')} /></div>}
          {resolvedActiveTool === 'history' && (() => {
            const pageSize = historyPageSize;
            const sortedTakes = [...takes].sort((a, b) => (a.take_number ?? 0) - (b.take_number ?? 0));
            const sortedCommits = [...commits].sort(
              (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
            );
            const totalItems = historyTab === 'takes' ? sortedTakes.length : sortedCommits.length;
            const pageCount = Math.max(1, Math.ceil(totalItems / pageSize));
            const safePage = Math.max(0, Math.min(pageCount - 1, historyPage));
            const visibleTakes = sortedTakes.slice(safePage * pageSize, (safePage + 1) * pageSize);

            const commitChronoNumMap = new Map<string, number>();
            sortedCommits.forEach((c, idx) => {
              commitChronoNumMap.set(c.id, idx + 1);
            });
            const getCommitCat = (c: (typeof commits)[number]) => {
              if (c.timeline_snapshot?.action) {
                return taskLabel(String(c.timeline_snapshot.action)).toUpperCase();
              }
              if (Array.isArray(c.timeline_snapshot?.tracks)) {
                return 'SNAPSHOT';
              }
              const msg = (c.message || '').toLowerCase();
              if (msg.includes('edit')) return 'EDIT';
              if (msg.includes('extend')) return 'EXTEND';
              if (msg.includes('extract') || msg.includes('stem')) return 'ISOLATE';
              if (msg.includes('lego') || msg.includes('layer')) return 'LAYER';
              if (msg.includes('remix')) return 'REMIX';
              return 'SESSION';
            };
            const visibleCommits = sortedCommits.slice(safePage * pageSize, (safePage + 1) * pageSize);
            const resolvedSelectedCommitId =
              selectedCommitId && visibleCommits.some((c) => c.id === selectedCommitId)
                ? selectedCommitId
                : visibleCommits[visibleCommits.length - 1]?.id || null;

            return (
              <div ref={historyPanelRef} className="toolbox-history-panel">
                <div className="toolbox-history-toolbar">
                  <div className="toolbox-history-tabs">
                    <button
                      type="button"
                      className={`toolbox-mode-btn ${historyTab === 'takes' ? 'active' : ''}`}
                      onClick={() => {
                        setHistoryTab('takes');
                        setHistoryPage(0);
                      }}
                    >
                      TAKES ({takes.length})
                    </button>
                    <button
                      type="button"
                      className={`toolbox-mode-btn ${historyTab === 'commits' ? 'active' : ''}`}
                      onClick={() => {
                        setHistoryTab('commits');
                        setHistoryPage(0);
                      }}
                    >
                      SNAPSHOTS ({commits.length})
                    </button>
                  </div>
                  {pageCount > 1 && (
                    <div className="toolbox-history-pager">
                      <button
                        type="button"
                        className="toolbox-mode-btn"
                        disabled={safePage <= 0}
                        aria-label="Previous history page"
                        onClick={() => setHistoryPage((p) => Math.max(0, p - 1))}
                      >
                        ‹
                      </button>
                      <span className="toolbox-history-page-indicator">
                        {safePage + 1}/{pageCount}
                      </span>
                      <button
                        type="button"
                        className="toolbox-mode-btn"
                        disabled={safePage >= pageCount - 1}
                        aria-label="Next history page"
                        onClick={() => setHistoryPage((p) => Math.min(pageCount - 1, p + 1))}
                      >
                        ›
                      </button>
                    </div>
                  )}
                </div>

                {historyTab === 'takes' ? (
                  <div className="toolbox-takes-section">
                    {takes.length === 0 ? (
                      <p data-guide="history.takes-empty" tabIndex={-1} className="toolbox-history-empty">No takes in session yet.</p>
                    ) : (
                      <div className="toolbox-takes-list">
                        {visibleTakes.map((take, idx) => {
                          const isSelected = displayTakeId ? displayTakeId === take.id :
                            selectedTrackId === take.id ||
                            (!takes.some((t) => t.id === selectedTrackId) && visibleTakes[0]?.id === take.id);
                          const active = mounted(take, tracks, takes);
                          return (
                            <div
                              key={take.id} data-guide-entity={take.id}
                              className={`toolbox-take-item ${active ? 'active' : ''} ${isSelected ? 'selected' : 'folded'}`}
                              onClick={() => {
                                if (onSelectTrack) onSelectTrack(take.id);
                                useDawStore.getState().setSelectedTrackId(take.id);
                              }}
                            >
                              <div className="toolbox-take-meta">
                                <span className="toolbox-take-num">#{take.take_number ?? idx + 1}</span>
                                <span className="toolbox-take-task">{taskLabel(take.task)}</span>
                                {take.editing_start != null && take.editing_end != null && (
                                  <span className="toolbox-take-range">
                                    [{formatTime(take.editing_start)}➔{formatTime(take.editing_end)}]
                                  </span>
                                )}
                              </div>
                              {isSelected && (
                                <div className="toolbox-take-actions">
                                  <button
                                    type="button"
                                    className="btn-base btn-variant-ghost btn-size-xs"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (auditionId === take.id) {
                                        dawEngine.stopAuditionTake();
                                      } else if (take.url) {
                                        if (onSelectTrack) onSelectTrack(take.id);
                                        const range = preview(take);
                                        dawEngine.auditionTake(take.url, range.start, range.end, range.timelineStart);
                                        useDawStore.setState({ auditionId: take.id });
                                      }
                                    }}
                                  >
                                    {auditionId === take.id ? 'STOP' : 'PLAY'}
                                  </button>
                                  <Tooltip title={active ? 'Unmount take' : 'Mount take as base'}>
                                    <button
                                      type="button"
                                      data-guide="history.take-mount" aria-pressed={active}
                                      className={`btn-base ${active ? 'btn-variant-primary' : 'btn-variant-ghost'} btn-size-xs`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleTake(take.id);
                                      }}
                                    >
                                      {active ? 'BASE' : 'MOUNT'}
                                    </button>
                                  </Tooltip>
                                  <Tooltip title="Delete take">
                                    <button
                                      type="button"
                                      className="btn-base btn-variant-ghost btn-size-xs toolbox-take-delete-btn"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        deleteTake(take.id);
                                      }}
                                    >
                                      <Trash2 size={11} />
                                    </button>
                                  </Tooltip>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="toolbox-commits-section">
                    {commits.length === 0 ? (
                      <p data-guide="history.snapshots-empty" tabIndex={-1} className="toolbox-history-empty">No snapshots yet.</p>
                    ) : (
                      <div className="toolbox-commits-list">
                        {visibleCommits.map((c) => {
                          const isSelected = resolvedSelectedCommitId === c.id;
                          const chronoNum = commitChronoNumMap.get(c.id) ?? 1;
                          const snapTakeId = c.timeline_snapshot?.activeTakeId
                            ? String(c.timeline_snapshot.activeTakeId)
                            : null;
                          return (
                            <div
                              key={c.id} data-guide-entity={c.id}
                              className={`toolbox-commit-item ${isSelected ? 'selected' : 'folded'}`}
                              onClick={() => setSelectedCommitId(c.id)}
                            >
                              <div className="toolbox-commit-meta">
                                <span className="toolbox-commit-badge">#{chronoNum}</span>
                                <span className="toolbox-commit-cat-tag">{getCommitCat(c)}</span>
                                <span className="toolbox-commit-msg">{c.message}</span>
                                <span className="toolbox-commit-time">
                                  {new Date(c.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </span>
                              </div>
                              {isSelected && (
                                <div data-guide="history.snapshot-actions" className="toolbox-commit-actions">
                                  {snapTakeId && (() => {
                                    const snapTake = takes.find((t) => t.id === snapTakeId);
                                    if (!snapTake?.url) return null;
                                    return (
                                      <button
                                        type="button"
                                        className="btn-base btn-variant-ghost btn-size-xs"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          if (onSelectTrack) onSelectTrack(snapTakeId);
                                          useDawStore.getState().setSelectedTrackId(snapTakeId);
                                          const range = preview(snapTake);
                                          dawEngine.auditionTake(snapTake.url!, range.start, range.end, range.timelineStart);
                                          useDawStore.setState({ auditionId: snapTakeId });
                                        }}
                                      >
                                        AUDITION
                                      </button>
                                    );
                                  })()}
                                  <button
                                    type="button"
                                    data-guide="history.restore" className="btn-base btn-variant-primary btn-size-xs"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (Array.isArray(c.timeline_snapshot?.tracks)) {
                                        useDawStore.getState().restoreSession([c], true);
                                        toast.success(`Restored snapshot: ${c.message}`);
                                      } else if (snapTakeId) {
                                        const snapTake = takes.find((t) => t.id === snapTakeId);
                                        const isBaseCommit = Boolean(
                                          snapTake &&
                                          (snapTake.task === 'text2music' ||
                                            snapTake.task === 'merge' ||
                                            (snapTake.provenance?.target === 'master' &&
                                              !snapTake.provenance?.region &&
                                              snapTake.editing_start == null))
                                        );
                                        if (isBaseCommit) {
                                          void useDawStore.getState().activateTake(snapTakeId, 'base');
                                        } else {
                                          void toggleTake(snapTakeId);
                                        }
                                      } else {
                                        toast.success(`Selected snapshot: ${c.message}`);
                                      }
                                    }}
                                  >
                                    RESTORE
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
        </div>

        {/* Bottom Dock: [MRU - PREVIEW] | [TOOL ICON] | [TOOL ICON] | [TOOL ICON] | [+N] */}
        <div className="toolbox-bottom-dock" role="tablist" aria-label="Manual Tool Selector">

          {/* 1. [MRU - PREVIEW] — Live Graphical Preview of Previous Manual Tool for 1-Tap Swap */}
          <Tooltip
            title={`Swap to ${mruToolDef.label}`}
            description={`${mruToolDef.desc}`}
          >
            <button
              type="button"
              className={`toolbox-mru-preview-btn ${mruToolDef.dirty ? 'is-dirty' : ''}`}
              onClick={() => handlePickTool(mruToolDef.id)}
              aria-label={`Switch to recent tool ${mruToolDef.label}`}
            >
              <div className="toolbox-mru-meta">
                <span className="toolbox-mru-label">{mruToolDef.label}</span>
                {mruToolDef.dirty && <span className="toolbox-tab-dirty-dot" aria-label="Modified" />}
              </div>
              <div className="toolbox-mru-graphic">
                <ToolMicroPreview toolId={mruToolDef.id} />
              </div>
            </button>
          </Tooltip>

          {/* 2. [TOOL ICON] x 3 — Direct Tool Buttons */}
          {primaryDockTools.map((tool) => {
            const Icon = tool.icon;
            const isActive = resolvedActiveTool === tool.id;
            return (
              <Tooltip key={tool.id} title={tool.label} description={tool.desc}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`toolbox-dock-tool-btn ${tool.className} ${isActive ? 'active' : ''} ${tool.dirty ? 'is-dirty' : ''}`}
                  onClick={() => handlePickTool(tool.id)}
                >
                  <Icon size={14} />
                  <span className="toolbox-dock-tool-label">{tool.label}</span>
                  {tool.dirty && <span className="toolbox-tab-dirty-dot" aria-label="Modified" />}
                </button>
              </Tooltip>
            );
          })}

          {/* 3. [+N] — Overflow Manual Tools Drawer with Live Graphical Previews */}
          <div className="toolbox-overflow-wrap">
            <Tooltip
              title="More Tools"
              description={overflowDockTools.map((t) => t.label).join(' • ')}
            >
              <button
                ref={overflowBtnRef}
                type="button"
                className={`toolbox-dock-more-btn ${isOverflowOpen ? 'open' : ''}`}
                aria-expanded={isOverflowOpen}
                aria-haspopup="menu"
                aria-label={`More manual tools (+${overflowDockTools.length})`}
                onClick={() => setIsOverflowOpen((prev) => !prev)}
              >
                <span className="toolbox-more-label">MORE</span>
                <span className="toolbox-more-count">+{overflowDockTools.length}</span>
              </button>
            </Tooltip>

            <Popover
              open={isOverflowOpen}
              onClose={() => setIsOverflowOpen(false)}
              anchorRef={overflowBtnRef}
              placement="top"
              align="end"
              mobileSheet
              sheetTitle="MANUAL TOOLS"
              guideAnchor="toolbox.overflow"
              className="toolbox-overflow-popover"
              role="menu"
              ariaLabel="Additional Manual Tools"
            >
              {overflowDockTools.map((tool) => {
                const Icon = tool.icon;
                const isActive = resolvedActiveTool === tool.id;
                return (
                  <button
                    key={tool.id}
                    type="button"
                    role="menuitem"
                    className={`toolbox-overflow-item ${isActive ? 'active' : ''}`}
                    onClick={() => handlePickTool(tool.id)}
                  >
                    <div className="toolbox-overflow-item-head">
                      <Icon size={13} />
                      <span className="toolbox-overflow-item-label">{tool.label}</span>
                      <span className="toolbox-overflow-item-meta">{tool.meta}</span>
                      {tool.dirty && <span className="toolbox-tab-dirty-dot" />}
                    </div>
                    <div className="toolbox-overflow-item-preview">
                      <ToolMicroPreview toolId={tool.id} />
                    </div>
                  </button>
                );
              })}
            </Popover>
          </div>
        </div>
      </div>
    </section>
  );
};
