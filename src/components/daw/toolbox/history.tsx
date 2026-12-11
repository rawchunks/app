import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import type { Commit } from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { mounted, preview, taskLabel } from '@/lib/daw/takes';
import { clock } from '@/lib/format';
import { useSize } from '@/hooks/use-viewport';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';

export interface HistoryPanelProps {
  selectedTrackId: string;
  onSelectTrack?: (trackId: string) => void;
  historyTab: 'takes' | 'commits';
  onTabChange: (tab: 'takes' | 'commits') => void;
  displayTakeId: string | null;
  selectedCommitId: string | null;
  onSelectCommitId: (id: string | null) => void;
}

function commitCategory(commit: Commit): string {
  const snap = commit.timeline_snapshot;
  if (typeof snap?.action === 'string' && snap.action.trim()) {
    return taskLabel(snap.action).toUpperCase();
  }
  const target = snap?.provenance?.target;
  if (typeof target === 'string' && target.trim()) {
    return target.trim().toUpperCase();
  }
  if (Array.isArray(snap?.tracks)) {
    return 'SNAPSHOT';
  }
  return 'SNAP';
}

export const HistoryPanel: React.FC<HistoryPanelProps> = ({
  selectedTrackId,
  onSelectTrack,
  historyTab,
  onTabChange,
  displayTakeId,
  selectedCommitId,
  onSelectCommitId,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const takes = useDawStore((s) => s.takes);
  const commits = useDawStore((s) => s.commits);
  const toggleTake = useDawStore((s) => s.toggleTake);
  const deleteTake = useDawStore((s) => s.deleteTake);
  const auditionId = useDawStore((s) => s.auditionId);

  const [historyPage, setHistoryPage] = useState(0);
  const [pickedTakeId, setPickedTakeId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const { width, height } = useSize(panelRef);

  useEffect(() => {
    if (displayTakeId) setPickedTakeId(displayTakeId);
  }, [displayTakeId]);

  useEffect(() => {
    if (!confirmDeleteId) return;
    const timer = window.setTimeout(() => setConfirmDeleteId(null), 3200);
    return () => window.clearTimeout(timer);
  }, [confirmDeleteId]);

  const pageSize = useMemo(() => {
    if (width <= 0 || height <= 0) return 6;
    const availH = Math.max(0, height - 38);
    const remH = Math.max(0, availH - 36);
    const foldedRows = Math.max(1, Math.floor(remH / 28));
    const chipW = width <= 420 ? 44 : 112;
    const perRow = Math.max(2, Math.floor(width / chipW));
    return Math.max(3, Math.min(16, 1 + foldedRows * perRow));
  }, [width, height]);

  const sortedTakes = useMemo(
    () => [...takes].sort((a, b) => (a.take_number ?? 0) - (b.take_number ?? 0)),
    [takes],
  );
  const sortedCommits = useMemo(
    () =>
      [...commits].sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
      ),
    [commits],
  );

  const commitChronoNumMap = useMemo(() => {
    const map = new Map<string, number>();
    sortedCommits.forEach((c, idx) => map.set(c.id, idx + 1));
    return map;
  }, [sortedCommits]);

  const totalItems = historyTab === 'takes' ? sortedTakes.length : sortedCommits.length;
  const pageCount = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.max(0, Math.min(pageCount - 1, historyPage));
  const visibleTakes = sortedTakes.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const visibleCommits = sortedCommits.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const resolvedSelectedCommitId =
    selectedCommitId && visibleCommits.some((c) => c.id === selectedCommitId)
      ? selectedCommitId
      : visibleCommits[visibleCommits.length - 1]?.id || null;

  return (
    <div ref={panelRef} className="toolbox-history-panel">
      <div className="toolbox-history-toolbar">
        <div className="toolbox-history-tabs">
          <button
            type="button"
            className={`toolbox-mode-btn ${historyTab === 'takes' ? 'active' : ''}`}
            onClick={() => {
              onTabChange('takes');
              setHistoryPage(0);
            }}
          >
            TAKES ({takes.length})
          </button>
          <button
            type="button"
            className={`toolbox-mode-btn ${historyTab === 'commits' ? 'active' : ''}`}
            onClick={() => {
              onTabChange('commits');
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
            <div data-guide="history.takes-empty" tabIndex={-1} className="toolbox-history-empty-card">
              <strong className="toolbox-history-empty-title">No Takes Yet</strong>
              <p className="toolbox-history-empty">
                AI edits, vocal layers, and stem renders appear here for instant audition and mounting.
              </p>
            </div>
          ) : (
            <div className="toolbox-takes-list">
              {visibleTakes.map((take, idx) => {
                const effectiveTakeId =
                  pickedTakeId && visibleTakes.some((t) => t.id === pickedTakeId)
                    ? pickedTakeId
                    : displayTakeId && visibleTakes.some((t) => t.id === displayTakeId)
                      ? displayTakeId
                      : null;
                const isSelected = effectiveTakeId
                  ? effectiveTakeId === take.id
                  : selectedTrackId === take.id ||
                    (!takes.some((t) => t.id === selectedTrackId) && visibleTakes[0]?.id === take.id);
                const active = mounted(take, tracks, takes);
                const isArmedDelete = confirmDeleteId === take.id;
                return (
                  <div
                    key={take.id}
                    data-guide-entity={take.id}
                    className={`toolbox-take-item ${active ? 'active' : ''} ${isSelected ? 'selected' : 'folded'}`}
                    onClick={() => {
                      setPickedTakeId(take.id);
                      setConfirmDeleteId(null);
                      if (onSelectTrack) onSelectTrack(take.id);
                      useDawStore.getState().setSelectedTrackId(take.id);
                    }}
                  >
                    <div className="toolbox-take-meta">
                      <span className="toolbox-take-num">#{take.take_number ?? idx + 1}</span>
                      <span className="toolbox-take-task">{taskLabel(take.task)}</span>
                      {take.editing_start != null && take.editing_end != null && (
                        <span className="toolbox-take-range">
                          [{clock(take.editing_start)}➔{clock(take.editing_end)}]
                        </span>
                      )}
                    </div>
                    {isSelected && (
                      <div className="toolbox-take-actions">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={(e: React.MouseEvent) => {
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
                        </Button>
                        <Tooltip title={active ? 'Unmount take' : 'Mount take as base'}>
                          <Button
                            size="xs"
                            variant={active ? 'primary' : 'ghost'}
                            data-guide="history.take-mount"
                            aria-pressed={active}
                            onClick={(e: React.MouseEvent) => {
                              e.stopPropagation();
                              void toggleTake(take.id);
                            }}
                          >
                            {active ? 'BASE' : 'MOUNT'}
                          </Button>
                        </Tooltip>
                        <Tooltip
                          title={isArmedDelete ? 'Confirm delete take' : 'Delete take'}
                          description={
                            isArmedDelete
                              ? 'Click again to permanently remove this take'
                              : 'Remove this take from the session'
                          }
                        >
                          <Button
                            size="xs"
                            variant={isArmedDelete ? 'danger' : 'ghost'}
                            className={`toolbox-take-delete-btn ${isArmedDelete ? 'is-armed' : ''}`}
                            aria-label={isArmedDelete ? 'Confirm delete take' : 'Delete take'}
                            onClick={(e: React.MouseEvent) => {
                              e.stopPropagation();
                              if (!isArmedDelete) {
                                setConfirmDeleteId(take.id);
                                return;
                              }
                              setConfirmDeleteId(null);
                              if (pickedTakeId === take.id) setPickedTakeId(null);
                              void deleteTake(take.id);
                            }}
                          >
                            {isArmedDelete ? <span>DEL?</span> : <Trash2 size={11} />}
                          </Button>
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
            <div data-guide="history.snapshots-empty" tabIndex={-1} className="toolbox-history-empty-card">
              <strong className="toolbox-history-empty-title">No Snapshots Yet</strong>
              <p className="toolbox-history-empty">
                Save a version from the branch menu to checkpoint your mix and restore anytime.
              </p>
            </div>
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
                    key={c.id}
                    data-guide-entity={c.id}
                    className={`toolbox-commit-item ${isSelected ? 'selected' : 'folded'}`}
                    onClick={() => onSelectCommitId(c.id)}
                  >
                    <div className="toolbox-commit-meta">
                      <span className="toolbox-commit-badge">#{chronoNum}</span>
                      <span className="toolbox-commit-cat-tag">{commitCategory(c)}</span>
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
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={(e: React.MouseEvent) => {
                                e.stopPropagation();
                                if (onSelectTrack) onSelectTrack(snapTakeId);
                                useDawStore.getState().setSelectedTrackId(snapTakeId);
                                const range = preview(snapTake);
                                dawEngine.auditionTake(snapTake.url, range.start, range.end, range.timelineStart);
                                useDawStore.setState({ auditionId: snapTakeId });
                              }}
                            >
                              AUDITION
                            </Button>
                          );
                        })()}
                        {(() => {
                          const canRestoreTracks = Array.isArray(c.timeline_snapshot?.tracks);
                          const canRestoreTake = Boolean(snapTakeId && takes.some((t) => t.id === snapTakeId));
                          const canRestore = canRestoreTracks || canRestoreTake;
                          return (
                            <Tooltip
                              title={canRestore ? 'Restore Snapshot' : 'Metadata Entry'}
                              description={
                                canRestore
                                  ? 'Restore timeline, tracks, and mix state from this snapshot'
                                  : 'This entry records metadata only and has no restorable audio snapshot'
                              }
                            >
                              <Button
                                size="xs"
                                variant={canRestore ? 'primary' : 'ghost'}
                                data-guide="history.restore"
                                disabled={!canRestore}
                                onClick={(e: React.MouseEvent) => {
                                  e.stopPropagation();
                                  if (canRestoreTracks) {
                                    useDawStore.getState().restoreSession([c], true);
                                    toast.success(`Restored snapshot: ${c.message}`);
                                  } else if (snapTakeId && canRestoreTake) {
                                    const snapTake = takes.find((t) => t.id === snapTakeId);
                                    const isBaseCommit = Boolean(
                                      snapTake &&
                                        (snapTake.task === 'text2music' ||
                                          snapTake.task === 'merge' ||
                                          (snapTake.provenance?.target === 'master' &&
                                            !snapTake.provenance?.region &&
                                            snapTake.editing_start == null)),
                                    );
                                    if (isBaseCommit) {
                                      void useDawStore.getState().activateTake(snapTakeId, 'base');
                                    } else {
                                      void toggleTake(snapTakeId);
                                    }
                                    toast.success(`Restored take from snapshot: ${c.message}`);
                                  }
                                }}
                              >
                                {canRestore ? 'RESTORE' : 'LOG'}
                              </Button>
                            </Tooltip>
                          );
                        })()}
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
};
