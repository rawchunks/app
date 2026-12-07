import React, { useState } from 'react';
import { Maximize2, Mic } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import type { Shot, Vocal } from '@/lib/video/types';
import { shotNumber, type DetailState, type PromptDraft } from '../meta';

export interface PromptTabProps {
  baseId: string;
  shot: Shot;
  onPatchShotLocal: (shotId: string, patch: Partial<Shot>) => void;
  onPatchShot: (shotId: string, patch: Record<string, unknown>) => void;
  onOpenDetail: (anchor: HTMLElement | null, detail: DetailState) => void;
  onOpenPromptEditor: (draft: PromptDraft) => void;
}

export const PromptTab: React.FC<PromptTabProps> = ({
  baseId,
  shot,
  onPatchShotLocal,
  onPatchShot,
  onOpenDetail,
  onOpenPromptEditor,
}) => {
  const [promptField, setPromptField] = useState<'motion' | 'start' | 'end'>('motion');
  const num = shotNumber(shot);

  return (
    <div className="video-shot-pane">
      {(shot.vocals?.length ?? 0) > 0 && (
        <div className={`video-lipsync-box ${shot.lipSync ? 'is-on' : ''}`}>
          <div className="video-lipsync-head">
            <Tooltip
              title="Lip-Sync Vocals"
              description={
                shot.lipSync
                  ? 'Vocal lip-sync enabled for this shot'
                  : 'Sync character mouth movement to vocal lyrics'
              }
            >
              <button
                type="button"
                className="video-lipsync-toggle"
                aria-pressed={Boolean(shot.lipSync)}
                onClick={() => onPatchShot(shot.id, { lipSync: !shot.lipSync })}
              >
                <Mic size={12} />
                <span>Sync: {shot.lipSync ? 'ON' : 'OFF'}</span>
              </button>
            </Tooltip>
            {shot.lipSync && shot.syncOffsetMs !== undefined && (
              <span className="video-dim">
                Lock {shot.syncOffsetMs >= 0 ? `+${shot.syncOffsetMs}` : shot.syncOffsetMs}ms
              </span>
            )}
          </div>
          <div className="video-vocal-chips">
            {(shot.vocals ?? []).slice(0, 5).map((v: Vocal, idx: number) => (
              <span key={`${v.songStartMs}-${idx}`} className="video-vocal-chip">
                <span className="video-vocal-ms">{(v.localStartMs / 1000).toFixed(2)}s</span>
                <span>{v.text}</span>
              </span>
            ))}
            {(shot.vocals?.length ?? 0) > 5 && (
              <Tooltip title="All Vocal Cues" description="Inspect every lyric timestamp in this shot">
                <button
                  type="button"
                  className="video-vocal-more-btn"
                  onClick={(e) => {
                    const allVocals = shot.vocals ?? [];
                    const fullLine = allVocals.map((v) => v.text).join(' ');
                    const timed = allVocals
                      .map((v) => `${(v.localStartMs / 1000).toFixed(2)}s  ${v.text}`)
                      .join('\n');
                    onOpenDetail(e.currentTarget, {
                      title: `Vocals · Shot ${num}`,
                      subtitle: `${allVocals.length} vocal cues`,
                      badge: shot.lipSync
                        ? { label: 'Sync ON', tone: 'accent' }
                        : { label: 'Sync OFF', tone: 'muted' },
                      sections: [
                        { label: 'Lyric Line', text: `“${fullLine}”` },
                        { label: 'Timestamps', text: timed, mono: true },
                      ],
                      copyText: `${fullLine}\n\n${timed}`,
                    });
                  }}
                  aria-label={`View all ${shot.vocals!.length} vocal cues`}
                >
                  <span>+{(shot.vocals?.length ?? 0) - 5}</span>
                  <Maximize2 size={10} aria-hidden="true" />
                </button>
              </Tooltip>
            )}
          </div>
          {shot.lipSync && (
            <input
              name="vocalCue"
              className="video-input"
              value={shot.vocalCue ?? ''}
              placeholder="Vocal delivery (e.g. shouts into mic, jaw tense)…"
              onChange={(e) => onPatchShotLocal(shot.id, { vocalCue: e.target.value })}
              onBlur={(e) => onPatchShot(shot.id, { vocalCue: e.target.value })}
            />
          )}
        </div>
      )}

      <div className="video-field video-field-grow">
        <div className="video-field-head">
          <div className="video-source-toggle" role="tablist" aria-label="Prompt field">
            {(
              [
                { id: 'motion', label: 'Motion' },
                { id: 'start', label: 'Start' },
                { id: 'end', label: 'End' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={promptField === tab.id}
                className={`video-seg-btn ${promptField === tab.id ? 'active' : ''}`}
                onClick={() => setPromptField(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <Tooltip
            title={
              promptField === 'motion'
                ? 'Expand Motion Prompt'
                : promptField === 'start'
                  ? 'Expand Start Frame Prompt'
                  : 'Expand End Frame Prompt'
            }
            description="Edit in a larger dialog"
          >
            <button
              type="button"
              className="video-detail-trigger"
              aria-label="Expand prompt editor"
              onClick={() => {
                if (promptField === 'start') {
                  onOpenPromptEditor({
                    kind: 'startFrame',
                    shotId: shot.id,
                    title: `Shot ${num} · Start Frame`,
                    value: shot.startFramePrompt ?? shot.prompt,
                  });
                } else if (promptField === 'end') {
                  onOpenPromptEditor({
                    kind: 'endFrame',
                    shotId: shot.id,
                    title: `Shot ${num} · End Frame`,
                    value: shot.endFramePrompt ?? '',
                  });
                } else {
                  onOpenPromptEditor({
                    kind: 'scene',
                    shotId: shot.id,
                    title: `Shot ${num} · Motion Prompt`,
                    value: shot.prompt,
                  });
                }
              }}
            >
              <Maximize2 size={11} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>

        <textarea
          id={`${baseId}-shot-prompt`}
          name={
            promptField === 'start' ? 'startFramePrompt' : promptField === 'end' ? 'endFramePrompt' : 'shotPrompt'
          }
          aria-label={
            promptField === 'start'
              ? 'Start frame prompt'
              : promptField === 'end'
                ? 'End frame prompt'
                : 'Motion prompt'
          }
          rows={4}
          className="video-textarea"
          value={
            promptField === 'start'
              ? (shot.startFramePrompt ?? shot.prompt)
              : promptField === 'end'
                ? (shot.endFramePrompt ?? '')
                : shot.prompt
          }
          placeholder={
            promptField === 'start'
              ? 'Opening still frame visual composition, subject, lighting…'
              : promptField === 'end'
                ? 'Optional closing keyframe visual composition…'
                : 'Describe the scene action, camera movement, and atmosphere…'
          }
          onChange={(e) => {
            const val = e.target.value;
            onPatchShotLocal(
              shot.id,
              promptField === 'start'
                ? { startFramePrompt: val }
                : promptField === 'end'
                  ? { endFramePrompt: val }
                  : { prompt: val },
            );
          }}
          onBlur={(e) => {
            const val = e.target.value;
            if (promptField === 'start') onPatchShot(shot.id, { startFramePrompt: val });
            else if (promptField === 'end') onPatchShot(shot.id, { endFramePrompt: val });
            else onPatchShot(shot.id, { prompt: val });
          }}
        />
      </div>

      <div className="video-two-col">
        <label className="video-field">
          <span>Camera</span>
          <input
            name="shotCamera"
            className="video-input"
            value={shot.camera}
            onChange={(e) => onPatchShotLocal(shot.id, { camera: e.target.value })}
            onBlur={(e) => onPatchShot(shot.id, { camera: e.target.value })}
          />
        </label>
        <label className="video-field">
          <span>Motion</span>
          <input
            name="shotMotion"
            className="video-input"
            value={shot.motion}
            onChange={(e) => onPatchShotLocal(shot.id, { motion: e.target.value })}
            onBlur={(e) => onPatchShot(shot.id, { motion: e.target.value })}
          />
        </label>
      </div>
    </div>
  );
};
