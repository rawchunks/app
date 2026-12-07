import React from 'react';
import { ChevronDown, Maximize2 } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';
import type { Accent, Cut, Mode, Shot, Transition } from '@/lib/video/types';
import { Takes } from '../controls';
import {
  ACCENTS,
  accentLabel,
  buildCutNoteDetail,
  cleanMessage,
  SHOT_LIMITS,
  TRANSITIONS,
  transitionLabel,
  type DetailState,
} from '../meta';

export interface CutTabProps {
  shot: Shot;
  edlCut: Cut | null;
  onPatchShot: (shotId: string, patch: Record<string, unknown>) => void;
  onOpenDetail: (anchor: HTMLElement | null, detail: DetailState) => void;
}

export const CutTab: React.FC<CutTabProps> = ({ shot, edlCut, onPatchShot, onOpenDetail }) => (
  <div className="video-shot-pane">
    {(shot.clipUrl || (shot.takes?.length ?? 0) > 1) && (
      <div className="video-nle-strip">
        {(shot.takes?.length ?? 0) > 1 && (
          <Takes
            shot={shot}
            compact={false}
            onSelectTake={(id, takeId) => onPatchShot(id, { activeTakeId: takeId })}
          />
        )}

        <div className="video-nudge-group" role="group" aria-label="Trim In">
          <span className="video-nudge-label">In</span>
          <Tooltip title="Trim In −0.1s" description="Start clip 0.1s earlier">
            <button
              type="button"
              className="video-nudge-btn"
              aria-label="Decrease trim in"
              onClick={() =>
                onPatchShot(shot.id, {
                  trimInSec: Math.max(
                    0,
                    Math.round(((shot.trimInSec ?? 0) - SHOT_LIMITS.trimStepSec) * 100) / 100,
                  ),
                })
              }
            >
              −
            </button>
          </Tooltip>
          <span className="video-nudge-val">{(shot.trimInSec ?? 0).toFixed(2)}s</span>
          <Tooltip title="Trim In +0.1s" description="Start clip 0.1s later">
            <button
              type="button"
              className="video-nudge-btn"
              aria-label="Increase trim in"
              onClick={() =>
                onPatchShot(shot.id, {
                  trimInSec: Math.min(
                    SHOT_LIMITS.maxTrimInSec,
                    Math.round(((shot.trimInSec ?? 0) + SHOT_LIMITS.trimStepSec) * 100) / 100,
                  ),
                })
              }
            >
              +
            </button>
          </Tooltip>
        </div>

        {shot.lipSync && (
          <div className="video-nudge-group" role="group" aria-label="Lip-Sync Nudge">
            <span className="video-nudge-label">Sync</span>
            <Tooltip title="Sync −50ms" description="Shift vocal lip-sync earlier by 50ms">
              <button
                type="button"
                className="video-nudge-btn"
                aria-label="Shift sync earlier by 50ms"
                onClick={() =>
                  onPatchShot(shot.id, {
                    syncNudgeMs: Math.max(
                      SHOT_LIMITS.minSyncNudgeMs,
                      (shot.syncNudgeMs ?? 0) - SHOT_LIMITS.syncNudgeStepMs,
                    ),
                  })
                }
              >
                −
              </button>
            </Tooltip>
            <span className="video-nudge-val">
              {(shot.syncNudgeMs ?? 0) >= 0 ? `+${shot.syncNudgeMs ?? 0}` : shot.syncNudgeMs}ms
            </span>
            <Tooltip title="Sync +50ms" description="Shift vocal lip-sync later by 50ms">
              <button
                type="button"
                className="video-nudge-btn"
                aria-label="Shift sync later by 50ms"
                onClick={() =>
                  onPatchShot(shot.id, {
                    syncNudgeMs: Math.min(
                      SHOT_LIMITS.maxSyncNudgeMs,
                      (shot.syncNudgeMs ?? 0) + SHOT_LIMITS.syncNudgeStepMs,
                    ),
                  })
                }
              >
                +
              </button>
            </Tooltip>
          </div>
        )}
      </div>
    )}

    {edlCut?.note && (
      <div className="video-edl-cut-row">
        <span className="video-edl-cut-badge">Final Cut</span>
        <span className="video-edl-cut-note">{cleanMessage(edlCut.note)}</span>
        <Tooltip title="Cut Note" description="Inspect full cut note for this shot">
          <button
            type="button"
            className="video-detail-trigger"
            aria-label="Inspect cut note"
            onClick={(e) => onOpenDetail(e.currentTarget, buildCutNoteDetail(shot, edlCut))}
          >
            <Maximize2 size={11} aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
    )}

    <div className="video-three-col">
      <div className="video-field">
        <span>Source</span>
        <Select value={shot.mode} onValueChange={(v) => onPatchShot(shot.id, { mode: v as Mode })}>
          <SelectTrigger className="video-select select-field-trigger" aria-label="Shot source">
            <span className="select-field-label">
              {shot.mode === 'image' ? 'Keyframe' : shot.mode === 'refs' ? 'Refs' : 'Prompt'}
            </span>
            <ChevronDown size={11} aria-hidden="true" />
          </SelectTrigger>
          <SelectContent sheetTitle="SHOT SOURCE">
            <SelectItem value="image">Keyframe</SelectItem>
            <SelectItem value="refs">Refs</SelectItem>
            <SelectItem value="text">Prompt</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="video-field">
        <span>Cut</span>
        <Select value={shot.transition} onValueChange={(v) => onPatchShot(shot.id, { transition: v as Transition })}>
          <SelectTrigger className="video-select select-field-trigger" aria-label="Shot transition">
            <span className="select-field-label">{transitionLabel(shot.transition)}</span>
            <ChevronDown size={11} aria-hidden="true" />
          </SelectTrigger>
          <SelectContent sheetTitle="SHOT TRANSITION">
            {TRANSITIONS.map((tx) => (
              <SelectItem key={tx.value} value={tx.value}>
                {tx.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="video-field">
        <span>Beat</span>
        <Select value={shot.accent} onValueChange={(v) => onPatchShot(shot.id, { accent: v as Accent })}>
          <SelectTrigger className="video-select select-field-trigger" aria-label="Beat accent">
            <span className="select-field-label">{accentLabel(shot.accent)}</span>
            <ChevronDown size={11} aria-hidden="true" />
          </SelectTrigger>
          <SelectContent sheetTitle="BEAT ACCENT" align="end">
            {ACCENTS.map((ac) => (
              <SelectItem key={ac.value} value={ac.value}>
                {ac.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  </div>
);
