import React, { useEffect, useRef, useState } from 'react';
import { Play, Plus, Square } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import type { DAWTrack } from '@/lib/daw/types';
import { useGuideOwner } from '@/components/guide/owners';
import type { GuideStep } from '@/components/guide/types';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';

export interface InstrumentPlayButtonProps {
  isPlaying: boolean;
  onToggle: () => void;
  shortcut?: string;
}

export const InstrumentPlayButton: React.FC<InstrumentPlayButtonProps> = ({
  isPlaying,
  onToggle,
  shortcut,
}) => (
  <Tooltip
    title={isPlaying ? 'Stop preview' : 'Preview layer'}
    shortcut={shortcut}
    position="bottom"
  >
    <button
      type="button"
      className={`editor-transport-play-btn daw-modal-play-btn wb-preview-play-btn ${isPlaying ? 'playing is-playing' : ''}`}
      onClick={onToggle}
      aria-label={isPlaying ? 'Pause' : 'Play'}
      aria-pressed={isPlaying}
    >
      {isPlaying ? <Square size={12} fill="currentColor" /> : <Play size={12} fill="currentColor" />}
      <span>{isPlaying ? 'STOP' : 'PLAY'}</span>
    </button>
  </Tooltip>
);

export interface SynthVersionPillsProps {
  track?: DAWTrack;
  variant?: 'board' | 'instrument';
  onAfterSwitch?: () => void;
  guideId?: string;
  label?: string;
  showOriginal?: boolean;
}

const DEFAULT_VERSION = [{ id: '1', number: 1, createdAt: '' }];

function defaultInstrumentLabel(track?: DAWTrack): string {
  if (!track) return 'Pattern';
  if (track.type === 'pianoroll') return 'Keys';
  if (track.type === 'sequencer') return 'Drums';
  if (track.type === 'strudel') return 'Code';
  return track.name || 'Pattern';
}

export const SynthVersionPills: React.FC<SynthVersionPillsProps> = ({
  track,
  variant = 'instrument',
  onAfterSwitch,
  guideId,
  label,
  showOriginal = false,
}) => {
  const selectSynthVersion = useDawStore((s) => s.selectSynthVersion);
  const addSynthVersion = useDawStore((s) => s.addSynthVersion);

  if (variant === 'board') {
    if (!track) return null;
    const isSynthTrack =
      track.type === 'pianoroll' ||
      track.type === 'sequencer' ||
      track.type === 'strudel';
    const hasSynthVersions =
      isSynthTrack || Boolean(track.versions && track.versions.length > 0);
    if (!hasSynthVersions) return null;

    const synthVersions =
      track.versions && track.versions.length > 0
        ? track.versions
        : DEFAULT_VERSION;
    const activeSynthVerId = isSynthTrack
      ? track.activeVersionId || synthVersions[synthVersions.length - 1]?.id || '1'
      : track.activeVersionId || null;

    return (
      <>
        {synthVersions.map((ver) => {
          const isVerActive = activeSynthVerId === ver.id;
          return (
            <Tooltip
              key={ver.id}
              title={`${track.name} #${ver.number}`}
              description={`Switch to version #${ver.number}`}
            >
              <button
                type="button"
                aria-pressed={isVerActive}
                className={`board-take-badge-pill board-badge-sub ${isVerActive ? 'selected mix-active' : ''}`}
                onClick={() => {
                  selectSynthVersion(track.id, ver.id);
                  onAfterSwitch?.();
                }}
              >
                #{ver.number}
              </button>
            </Tooltip>
          );
        })}
        <Tooltip
          title={`New ${track.name} Version`}
          description={`Create version #${synthVersions.length + 1} on this lane`}
        >
          <button
            type="button"
            className="board-take-badge-pill board-badge-sub add"
            aria-label={`Create new ${track.name} version`}
            onClick={() => {
              addSynthVersion(track.id);
              onAfterSwitch?.();
            }}
          >
            +
          </button>
        </Tooltip>
      </>
    );
  }

  const versions =
    track?.versions && track.versions.length > 0 ? track.versions : DEFAULT_VERSION;
  const hasOriginal = Boolean(
    showOriginal && track && track.type === 'stem' && track.hasOriginalStem !== false,
  );
  const activeVerId =
    track?.type === 'stem'
      ? track.activeVersionId || null
      : track?.activeVersionId || versions[versions.length - 1]?.id;
  const resolvedLabel = label || defaultInstrumentLabel(track);

  return (
    <div data-guide={guideId} className="synth-version-pills">
      {hasOriginal && track && (
        <Tooltip title={resolvedLabel === 'Drums' ? 'Original Drum Stem' : `Original ${resolvedLabel} Stem`}>
          <button
            type="button"
            className={`synth-ver-pill ${!activeVerId ? 'active' : ''}`}
            onClick={() => {
              selectSynthVersion(track.id, 'ORG');
              onAfterSwitch?.();
            }}
          >
            ORG
          </button>
        </Tooltip>
      )}
      {versions.map((ver) => (
        <Tooltip key={ver.id} title={`${resolvedLabel} Version #${ver.number}`}>
          <button
            type="button"
            className={`synth-ver-pill ${activeVerId === ver.id ? 'active' : ''}`}
            disabled={!track}
            onClick={() => {
              if (!track) return;
              selectSynthVersion(track.id, ver.id);
              onAfterSwitch?.();
            }}
          >
            #{ver.number}
          </button>
        </Tooltip>
      ))}
      {track && (
        <Tooltip
          title={`New ${resolvedLabel} Version`}
          description={`Create a fresh version (#N+1) on this ${resolvedLabel} lane`}
        >
          <button
            type="button"
            className="synth-ver-pill add"
            onClick={() => {
              addSynthVersion(track.id);
              onAfterSwitch?.();
            }}
            aria-label={`Create new ${resolvedLabel} version`}
          >
            <Plus size={11} />
          </button>
        </Tooltip>
      )}
    </div>
  );
};

export interface EmptyInstrumentCardProps {
  classPrefix: 'pianoroll' | 'sequencer' | 'strudel' | 'sampler';
  icon: React.ReactNode;
  description: string;
  fullLabel: string;
  shortLabel?: string;
  guideId: string;
  onCreate: () => void;
  title?: string;
  qwertyHint?: string;
  previewAction?: React.ReactNode;
}

export const EmptyInstrumentCard: React.FC<EmptyInstrumentCardProps> = ({
  classPrefix,
  icon,
  description,
  fullLabel,
  shortLabel = 'CREATE',
  guideId,
  onCreate,
  title,
  qwertyHint,
  previewAction,
}) => {
  const iconClass = `${classPrefix}-empty-icon`;
  const renderedIcon = React.isValidElement<{ className?: string }>(icon)
    ? React.cloneElement(icon, {
        className: icon.props.className
          ? `${icon.props.className} ${iconClass}`
          : iconClass,
      })
    : <span className={iconClass}>{icon}</span>;

  const baseDesc =
    qwertyHint && description.endsWith('.')
      ? description.slice(0, -1)
      : description;

  return (
    <div className={`${classPrefix}-empty-card wb-inst-row`}>
      <div className="wb-inst-lead">
        {renderedIcon}
        <span className="wb-inst-title">{(title ?? fullLabel).toUpperCase()}</span>
      </div>
      <Tooltip
        title={title ?? fullLabel}
        description={description}
        className="daw-empty-desc-wrap wb-inst-desc-wrap"
      >
        <p className={`${classPrefix}-empty-desc wb-inst-desc`}>
          {qwertyHint ? (
            <>
              {baseDesc}
              <span className="daw-qwerty-hint"> {qwertyHint}</span>.
            </>
          ) : (
            description
          )}
        </p>
      </Tooltip>
      <div className="wb-inst-actions">
        {previewAction}
        <Button
          data-guide={guideId}
          size="sm"
          variant="primary"
          className="wb-inst-cta"
          onClick={onCreate}
        >
          <Plus size={13} />
          <span className="daw-create-label-full">{fullLabel}</span>
          <span className="daw-create-label-short">{shortLabel}</span>
        </Button>
      </div>
    </div>
  );
};

export interface ActiveInstrumentRowProps {
  classPrefix: 'pianoroll' | 'sequencer' | 'strudel' | 'sampler';
  icon: React.ReactNode;
  title: string;
  summary: string;
  ctaFull: string;
  ctaShort?: string;
  versionPills?: React.ReactNode;
  previewAction?: React.ReactNode;
  onOpen: () => void;
}

export const ActiveInstrumentRow: React.FC<ActiveInstrumentRowProps> = ({
  classPrefix,
  icon,
  title,
  summary,
  ctaFull,
  ctaShort = 'OPEN',
  versionPills,
  previewAction,
  onOpen,
}) => (
  <div className={`${classPrefix}-active-card wb-inst-row is-active`}>
    <div className="wb-inst-lead">
      <span className={`${classPrefix}-empty-icon`}>{icon}</span>
      <span className="wb-inst-title">{title.toUpperCase()}</span>
      {versionPills}
    </div>
    <p className="wb-inst-desc" title={summary}>
      {summary}
    </p>
    <div className="wb-inst-actions">
      {previewAction}
      <Button size="sm" variant="secondary" className="wb-inst-cta" onClick={onOpen}>
        <span className="daw-create-label-full">{ctaFull}</span>
        <span className="daw-create-label-short">{ctaShort}</span>
      </Button>
    </div>
  </div>
);

export interface UseInstrumentModalOptions {
  tool: 'pianoroll' | 'sequencer' | 'strudel';
  ownerId: 'keys' | 'drums' | 'code';
  trackId?: string;
  active?: boolean;
  createGuideTarget: string;
  createDescription: string;
  modalStepIds?: readonly string[];
  focusForStep?: (step: GuideStep) => string | undefined;
  onGuideStep?: (step: GuideStep) => void;
}

export function useInstrumentModal({
  tool,
  ownerId,
  trackId,
  active = true,
  createGuideTarget,
  createDescription,
  modalStepIds,
  focusForStep,
  onGuideStep,
}: UseInstrumentModalOptions) {
  const songId = useDawStore((s) => s.songId);
  const pendingModalTrackId = useDawStore((s) => s.pendingModalTrackId);
  const clearPendingModalTrackId = useDawStore((s) => s.clearPendingModalTrackId);
  const pendingModalTool = useDawStore((s) => s.pendingModalTool);
  const clearPendingModalTool = useDawStore((s) => s.clearPendingModalTool);

  const [isModalOpen, setIsModalOpen] = useState(false);

  useEffect(() => {
    if (pendingModalTool === tool) {
      setIsModalOpen(true);
      clearPendingModalTool();
    } else if (trackId && pendingModalTrackId === trackId) {
      setIsModalOpen(true);
      clearPendingModalTrackId();
    }
  }, [
    tool,
    trackId,
    pendingModalTrackId,
    clearPendingModalTrackId,
    pendingModalTool,
    clearPendingModalTool,
  ]);

  const guideTrackRef = useRef(trackId);
  guideTrackRef.current = trackId;
  const guideOpenRef = useRef(isModalOpen);
  guideOpenRef.current = isModalOpen;

  useGuideOwner({
    id: ownerId,
    scope: songId ?? 'loading',
    handles: (step) => active && step.owner === ownerId,
    prepare: ({ step, bind }) => {
      if (!trackId) {
        return {
          retry: () => Boolean(guideTrackRef.current),
          target: createGuideTarget,
          description: createDescription,
        };
      }
      const lane = bind(`${ownerId}-lane`, trackId);
      if (lane !== trackId) {
        return {
          unavailable:
            'The selected lane changed. Reopen this guide from the lane you want.',
        };
      }
      const wasOpen = bind(`${ownerId}-was-open`, isModalOpen ? 'yes' : 'no');
      const wantsOpen = modalStepIds
        ? modalStepIds.includes(step.id)
        : step.owner === ownerId;
      setIsModalOpen(wantsOpen);
      onGuideStep?.(step);
      return {
        leave: (next) => {
          if (next?.owner === ownerId) return;
          if (wasOpen === 'no' && guideOpenRef.current === wantsOpen) {
            setIsModalOpen(false);
          }
        },
        focus: focusForStep?.(step),
      };
    },
  });

  return { isModalOpen, setIsModalOpen };
}
