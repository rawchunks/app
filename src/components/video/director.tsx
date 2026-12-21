import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Film,
  Loader2,
  Maximize2,
  Palette,
  Send,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { useSize } from '@/hooks/use-viewport';
import { duration as formatTime } from '@/lib/format';
import type { Section, Shot } from '@/lib/video/types';
import {
  buildEdlDetail,
  buildThoughtsDetail,
  cleanMessage,
  shotNumber,
  type ActivityStep,
  type ClientOp,
  type DetailState,
  type Edl,
  type Message,
  type Scope,
} from './meta';

export interface DirectorProps {
  baseId: string;
  hasPlan: boolean;
  isPlanning: boolean;
  isPlanningFresh: boolean;
  hasRunningPipeline: boolean;
  runningOpsCount: number;
  elapsedSec: number;
  ops: ClientOp[];
  steps: ActivityStep[];
  visibleSteps: ActivityStep[];
  hiddenStepCount: number;
  thoughtStream: string;
  sections: Section[];
  shots: Shot[];
  completedSectionIds: string[];
  edl: Edl | null;
  isAssemblyStale: boolean;
  messages: Message[];
  scope: Scope;
  selectedSection: Section | null;
  selectedShot: Shot | null;
  chatInput: string;
  styleCount: number;
  styleLabel: string;
  styleFullLabel: string;
  styleDescription: string;
  onChatInputChange: (val: string) => void;
  onScopeChange: (scope: Scope) => void;
  onOpenStyles: () => void;
  onResetStyle: () => void;
  onSubmitPlan: (rawText: string) => void;
  onStopPipeline: () => void;
  onCancelOp: (op: ClientOp) => void;
  onClearActivity: () => void;
  onOpenDetail: (anchor: HTMLElement | null, detail: DetailState) => void;
}

export const Director: React.FC<DirectorProps> = ({
  baseId,
  hasPlan,
  isPlanning,
  isPlanningFresh,
  hasRunningPipeline,
  runningOpsCount,
  elapsedSec,
  ops,
  steps,
  visibleSteps,
  hiddenStepCount,
  thoughtStream,
  sections,
  shots,
  completedSectionIds,
  edl,
  isAssemblyStale,
  messages,
  scope,
  selectedSection,
  selectedShot,
  chatInput,
  styleCount,
  styleLabel,
  styleFullLabel,
  styleDescription,
  onChatInputChange,
  onScopeChange,
  onOpenStyles,
  onResetStyle,
  onSubmitPlan,
  onStopPipeline,
  onCancelOp,
  onClearActivity,
  onOpenDetail,
}) => {
  const chatBodyRef = useRef<HTMLDivElement | null>(null);
  const { height: chatHeight } = useSize(chatBodyRef);
  const perPage = useMemo(() => {
    if (chatHeight <= 0) return 3;
    return Math.max(2, Math.min(5, Math.floor((chatHeight - 6) / 86)));
  }, [chatHeight]);

  const totalPages = Math.max(1, Math.ceil(messages.length / perPage));
  const [page, setPage] = useState(() => Math.max(0, totalPages - 1));
  const prevTotalRef = useRef(totalPages);
  const prevCountRef = useRef(messages.length);

  // Follow latest page automatically when new messages arrive and user is on the latest page
  useEffect(() => {
    const grew = messages.length > prevCountRef.current;
    const prevLast = Math.max(0, prevTotalRef.current - 1);
    const nextLast = Math.max(0, totalPages - 1);
    setPage((cur) => {
      if (grew && cur >= prevLast) return nextLast;
      return Math.max(0, Math.min(cur, nextLast));
    });
    prevTotalRef.current = totalPages;
    prevCountRef.current = messages.length;
  }, [messages.length, totalPages]);

  const clampedPage = Math.max(0, Math.min(page, totalPages - 1));
  const pageMessages = useMemo(() => {
    if (messages.length === 0) return [];
    const end =
      clampedPage === totalPages - 1
        ? messages.length
        : Math.min(messages.length, (clampedPage + 1) * perPage);
    const start = Math.max(0, end - perPage);
    return messages.slice(start, end);
  }, [messages, clampedPage, totalPages, perPage]);

  const showOpsList =
    ops.length > 0 &&
    !(
      ops.length === 1 &&
      (ops[0].type === 'concepts' || ops[0].type === 'plan' || ops[0].type === 'assemble') &&
      steps.length > 0
    );

  const activityRows: Array<{
    id: string;
    label: string;
    detail?: string;
    status: 'running' | 'done' | 'error';
    op?: ClientOp;
  }> = showOpsList
    ? ops.slice(0, 4).map((op) => ({
        id: op.id,
        label: op.label,
        detail: op.detail,
        status: op.status,
        op,
      }))
    : visibleSteps.map((st) => ({
        id: st.id,
        label: st.label,
        detail: st.detail,
        status: st.status,
      }));

  const overflowCount = showOpsList ? Math.max(0, ops.length - 4) : hiddenStepCount;

  return (
    <div className="video-rail-panel" role="tabpanel" aria-labelledby={`${baseId}-rail-director`}>
      {/* Bounded Live Activity Queue Card */}
      {(ops.length > 0 || steps.length > 0) && (
        <div className={`video-activity-card ${hasRunningPipeline ? 'is-live' : ''}`}>
          <div className="video-activity-head">
            <span className="video-activity-title">
              {hasRunningPipeline ? (
                <>
                  <Loader2 size={12} className="video-spin" />
                  <span>
                    {runningOpsCount > 1 ? `${runningOpsCount} Tasks` : 'Working'} · {formatTime(elapsedSec)}
                  </span>
                </>
              ) : ops.some((o) => o.status === 'error') || steps.some((st) => st.status === 'error') ? (
                <>
                  <X size={12} />
                  <span>{ops.some((o) => o.detail === 'Stopped') ? 'Stopped' : 'Attention'}</span>
                </>
              ) : (
                <>
                  <Check size={12} />
                  <span>Completed</span>
                </>
              )}
            </span>
            {hasRunningPipeline ? (
              <button type="button" className="video-stop-btn" onClick={onStopPipeline}>
                <Square size={11} />
                <span>{runningOpsCount > 1 ? 'Stop all' : 'Stop'}</span>
              </button>
            ) : (
              <button
                type="button"
                className="video-clear-btn"
                onClick={onClearActivity}
                aria-label="Dismiss activity log"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <ul className="video-step-list">
            {activityRows.map((row) => (
              <li key={row.id} className={`video-step-row is-${row.status}`}>
                {row.status === 'running' ? (
                  <Loader2 size={11} className="video-spin" />
                ) : row.status === 'done' ? (
                  <Check size={11} />
                ) : (
                  <X size={11} />
                )}
                <span className="video-step-label">{row.label}</span>
                {row.detail && <span className="video-step-detail">{row.detail}</span>}
                {row.detail && (
                  <Tooltip title="Inspect Details" description={row.label}>
                    <button
                      type="button"
                      className="video-detail-trigger"
                      onClick={(e) =>
                        onOpenDetail(e.currentTarget, {
                          title: row.label,
                          badge: {
                            label: row.status === 'running' ? 'Running' : row.status === 'done' ? 'Done' : 'Error',
                            tone: row.status === 'running' ? 'warning' : row.status === 'done' ? 'primary' : 'error',
                          },
                          sections: [{ label: 'Details', text: row.detail! }],
                          copyText: `${row.label}\n${row.detail}`,
                        })
                      }
                      aria-label={`Inspect ${row.label} details`}
                    >
                      <Maximize2 size={10} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
                {row.op && row.status === 'running' && (
                  <Tooltip title={`Stop ${row.label}`}>
                    <button
                      type="button"
                      className="video-op-cancel"
                      onClick={() => onCancelOp(row.op!)}
                      aria-label={`Stop ${row.label}`}
                    >
                      <X size={10} />
                    </button>
                  </Tooltip>
                )}
              </li>
            ))}
            {overflowCount > 0 && (
              <li className="video-step-row video-step-overflow">
                <button
                  type="button"
                  className="video-overflow-expand-btn"
                  onClick={(e) => {
                    const source = showOpsList ? ops : steps;
                    const lines = source.map(
                      (item) => `[${item.status.toUpperCase()}] ${item.label}${item.detail ? ` — ${item.detail}` : ''}`,
                    );
                    onOpenDetail(e.currentTarget, {
                      title: showOpsList ? `Active Queue (${ops.length})` : `Activity Log (${steps.length})`,
                      sections: [{ label: showOpsList ? 'All Tasks' : 'All Steps', text: lines.join('\n'), mono: true }],
                      copyText: lines.join('\n'),
                    });
                  }}
                >
                  <span>+{overflowCount} more in {showOpsList ? 'queue' : 'log'}</span>
                  <Maximize2 size={10} aria-hidden="true" />
                </button>
              </li>
            )}
          </ul>

          {isPlanning && sections.length > 0 && (
            <div className="video-sec-pills-live">
              {sections.map((sec) => {
                const done = completedSectionIds.includes(sec.id) || sec.shots.some((sh) => Boolean(sh.prompt));
                return (
                  <span key={sec.id} className={`video-sec-live-pill ${done ? 'is-done' : ''}`}>
                    {sec.label}
                  </span>
                );
              })}
            </div>
          )}

          {/* Bounded inline Director Notes preview + Live Paginated Detail Sheet trigger */}
          {thoughtStream && (
            <details className="video-thought-box">
              <summary className="video-thought-summary">
                <ChevronRight size={12} className="video-world-chevron" aria-hidden="true" />
                <span>Director notes</span>
                <Tooltip title="Expand Director Notes" description="Read live notes in a full paginated view">
                  <button
                    type="button"
                    className="video-detail-trigger"
                    aria-label="Inspect full Director notes"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onOpenDetail(e.currentTarget, buildThoughtsDetail(thoughtStream));
                    }}
                  >
                    <Maximize2 size={10} aria-hidden="true" />
                  </button>
                </Tooltip>
              </summary>
              <p className="video-thought-text">{thoughtStream}</p>
            </details>
          )}
        </div>
      )}

      {/* Final Cut Summary Card */}
      {edl?.summary && !hasRunningPipeline && (
        <div className={`video-edl-card ${isAssemblyStale ? 'is-stale' : ''}`}>
          <div className="video-edl-head">
            <span className="video-edl-badge">
              <Film size={11} aria-hidden="true" />
              <span>Final Cut #{edl.rev}</span>
            </span>
            <div className="video-edl-head-right">
              {isAssemblyStale && <span className="video-edl-stale">Changes pending</span>}
              <Tooltip title="Full Cut Notes" description="Read final cut summary & per-shot notes">
                <button
                  type="button"
                  className="video-detail-trigger"
                  aria-label="Inspect full final cut notes"
                  onClick={(e) => onOpenDetail(e.currentTarget, buildEdlDetail(edl, shots, isAssemblyStale))}
                >
                  <Maximize2 size={11} aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          </div>
          <p className="video-edl-summary">{cleanMessage(edl.summary)}</p>
        </div>
      )}

      {/* Zero-Scroll Paginated Director Chat Feed */}
      <div className="video-chat-wrap">
        {totalPages > 1 && (
          <div className="video-chat-pager" role="navigation" aria-label="Chat history pages">
            <button
              type="button"
              className="video-mini-btn"
              disabled={clampedPage <= 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              aria-label="Earlier messages"
            >
              <ChevronLeft size={11} aria-hidden="true" />
              <span>Earlier</span>
            </button>
            <span className="video-dim">
              {clampedPage + 1}/{totalPages}
            </span>
            <button
              type="button"
              className="video-mini-btn"
              disabled={clampedPage >= totalPages - 1}
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              aria-label="Newer messages"
            >
              <span>Newer</span>
              <ChevronRight size={11} aria-hidden="true" />
            </button>
            {clampedPage < totalPages - 1 && (
              <button
                type="button"
                className="video-mini-btn video-chat-jump-btn"
                onClick={() => setPage(totalPages - 1)}
                aria-label="Jump to latest messages"
              >
                <ArrowDown size={11} aria-hidden="true" />
                <span>Latest</span>
              </button>
            )}
          </div>
        )}

        <div ref={chatBodyRef} className="video-chat-body" aria-live="polite">
          <div className="video-chat-messages">
            {messages.length === 0 ? (
              <div className="video-chat-empty">
                <strong>Direct your music video</strong>
                <p>
                  Describe a visual concept, mood, or story below — or click Plan to pitch beat-locked scenes and
                  opening sketches across every section.
                </p>
              </div>
            ) : (
              pageMessages.map((m) => {
                const text = cleanMessage(m.text);
                const isLong = text.length > 200;
                return (
                  <div key={m.id} className={`video-msg is-${m.role}`}>
                    <div className="video-msg-head">
                      <span className="video-msg-role">{m.role === 'user' ? 'You' : 'Director'}</span>
                      {isLong && (
                        <Tooltip title="Read Full Message" description="Inspect full message text">
                          <button
                            type="button"
                            className="video-detail-trigger"
                            aria-label="Inspect full message"
                            onClick={(e) =>
                              onOpenDetail(e.currentTarget, {
                                title: m.role === 'user' ? 'Your Note' : 'Director',
                                sections: [{ text }],
                                copyText: text,
                              })
                            }
                          >
                            <Maximize2 size={10} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                    <p className="video-msg-text">{text}</p>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Chat Composer */}
      <form
        className="video-chat-composer"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          const raw = String(fd.get('direction') ?? chatInput);
          onSubmitPlan(raw);
        }}
      >
        <div className="video-scope-row" role="group" aria-label={hasPlan ? 'Chat Target and Style' : 'Visual Style'}>
          {hasPlan && (
            <>
              <span className="video-scope-label">Target:</span>
              <Tooltip title="Whole Song" description="Apply direction across the entire storyboard">
                <button
                  type="button"
                  className="video-seg-btn"
                  aria-pressed={scope === 'song'}
                  onClick={() => onScopeChange('song')}
                >
                  Whole Song
                </button>
              </Tooltip>
              {selectedSection && (
                <Tooltip title={selectedSection.label} description="Revise shots in the selected section only">
                  <button
                    type="button"
                    className="video-seg-btn"
                    aria-pressed={scope === 'section'}
                    onClick={() => onScopeChange('section')}
                  >
                    {selectedSection.label}
                  </button>
                </Tooltip>
              )}
              {selectedShot && (
                <Tooltip
                  title={`Shot ${shotNumber(selectedShot)}`}
                  description="Revise the selected shot only"
                >
                  <button
                    type="button"
                    className="video-seg-btn"
                    aria-pressed={scope === 'shot'}
                    onClick={() => onScopeChange('shot')}
                  >
                    Shot {shotNumber(selectedShot)}
                  </button>
                </Tooltip>
              )}
            </>
          )}

          <div
            className={`studio-voice-pill-group video-style-pill-group ${hasPlan ? 'is-right' : ''} ${styleCount > 0 ? 'configured' : ''}`}
          >
            <Tooltip
              title={
                styleCount === 0
                  ? hasPlan
                    ? 'Visual Style · Auto'
                    : 'Visual Styles · Auto'
                  : `${styleCount > 1 ? 'Visual Styles' : 'Visual Style'} · ${styleFullLabel}`
              }
              description={styleDescription}
            >
              <button
                type="button"
                className={`studio-param-pill-mini video-style-trigger ${styleCount > 0 ? 'configured' : ''}`}
                disabled={isPlanningFresh}
                onClick={onOpenStyles}
                aria-label={`Visual styles: ${styleFullLabel}`}
              >
                <Palette size={11} aria-hidden="true" className="video-style-trigger-icon" />
                <span className="studio-param-pill-label">{hasPlan ? 'STYLE' : 'STYLES'}</span>
                <span className="studio-param-pill-val">{styleLabel.toUpperCase()}</span>
              </button>
            </Tooltip>
            {styleCount > 0 && (
              <Tooltip title="Reset to Auto" description="Let Director choose the visual style freely">
                <button
                  type="button"
                  className="studio-voice-clear-btn video-style-clear-btn"
                  disabled={isPlanningFresh}
                  onClick={onResetStyle}
                  aria-label="Reset visual styles to Auto"
                >
                  <X size={10} aria-hidden="true" />
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        <div className="video-composer-row">
          <textarea
            name="direction"
            rows={2}
            className="video-textarea"
            value={chatInput}
            disabled={isPlanningFresh}
            onChange={(e) => onChatInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                onSubmitPlan(e.currentTarget.value);
              }
            }}
            placeholder={
              hasPlan
                ? `Chat with Director about ${
                    scope === 'shot' && selectedShot
                      ? `Shot ${shotNumber(selectedShot)}`
                      : scope === 'section' && selectedSection
                        ? selectedSection.label
                        : 'this song'
                  }…`
                : 'Describe a style, setting, or story (optional)…'
            }
          />
          <Tooltip title={hasPlan ? 'Send to Director' : 'Plan Storyboard'} shortcut="Enter">
            <button
              type="submit"
              className="video-send-btn"
              disabled={isPlanningFresh}
              aria-label={hasPlan ? 'Send message to Director' : 'Plan Storyboard'}
            >
              {isPlanning ? (
                <Loader2 size={14} className="video-spin" />
              ) : hasPlan ? (
                <Send size={14} />
              ) : (
                <Sparkles size={14} />
              )}
            </button>
          </Tooltip>
        </div>
      </form>
    </div>
  );
};
