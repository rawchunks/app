import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Pencil, Play, Plus, Square, Trash2 } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import { isSynthPluginDevice, type DAWTrack, type InstrumentKind } from '@/lib/daw/types';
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
  if (!track) return 'Code';
  if (track.type === 'pianoroll') return 'Keys';
  if (track.type === 'sequencer') return 'Drums';
  if (track.type === 'strudel') return 'Code';
  return track.name || 'Code';
}

export const SynthVersionPills: React.FC<SynthVersionPillsProps> = ({
  track,
  variant = 'instrument',
  onAfterSwitch,
  guideId,
  label,
  showOriginal = false,
}) => {
  const selectLaneVersion = useDawStore((s) => s.selectLaneVersion);
  const selectSynthVersion = useDawStore((s) => s.selectSynthVersion);
  const addSynthVersion = useDawStore((s) => s.addSynthVersion);
  const hasPersistedVersions = Boolean(track?.versions && track.versions.length > 0);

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
                  if (hasPersistedVersions) {
                    selectSynthVersion(track.id, ver.id);
                  } else if (track.type === 'stem') {
                    addSynthVersion(track.id);
                  }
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

  const nextVersionNumber =
    track?.type === 'stem' && !hasPersistedVersions
      ? 1
      : versions.reduce((maxNum, v) => Math.max(maxNum, Number(v.number) || 0), 0) + 1;

  return (
    <div data-guide={guideId} className="synth-version-pills">
      {hasOriginal && track && (
        <Tooltip title={resolvedLabel === 'Drums' ? 'Original Drum Stem' : `Original ${resolvedLabel} Stem`}>
          <button
            type="button"
            className={`synth-ver-pill ${!activeVerId ? 'active' : ''}`}
            onClick={() => {
              void selectLaneVersion(track.id, 'ORG').then(() => onAfterSwitch?.());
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
              if (hasPersistedVersions) {
                selectSynthVersion(track.id, ver.id);
              } else if (track.type === 'stem') {
                addSynthVersion(track.id);
              }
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
          description={`Create version #${nextVersionNumber} on this ${resolvedLabel} lane`}
        >
          <button
            type="button"
            className="synth-ver-pill add"
            onClick={() => {
              addSynthVersion(track.id);
              onAfterSwitch?.();
            }}
            aria-label={`Create new ${resolvedLabel} version #${nextVersionNumber}`}
          >
            <Plus size={11} />
          </button>
        </Tooltip>
      )}
    </div>
  );
};

export interface InstrumentInstanceSwitcherProps {
  activeTrackId?: string;
  filterKinds?: readonly InstrumentKind[];
  compact?: boolean;
  onSelectInstance?: (track: DAWTrack) => void;
  onCreateInstance?: (track: DAWTrack) => void;
}

const INSTANCE_CREATE_OPTIONS: ReadonlyArray<{ kind: InstrumentKind; label: string; short: string }> = [
  { kind: 'keys', label: 'Keys / Synth', short: 'Keys' },
  { kind: 'drums', label: 'Drums 16-Pad', short: 'Drums' },
  { kind: 'sampler', label: 'Sampler', short: 'Sampler' },
  { kind: 'pattern', label: 'Code', short: 'Code' },
];

export function resolveTrackInstrumentKind(track: DAWTrack): InstrumentKind | null {
  if (track.instrumentKind) return track.instrumentKind;
  if (track.type === 'pianoroll') return 'keys';
  if (track.type === 'sequencer') return 'drums';
  if (track.type === 'strudel') return 'pattern';
  if (track.type === 'sample') return 'sampler';
  return null;
}

export const InstrumentInstanceSwitcher: React.FC<InstrumentInstanceSwitcherProps> = ({
  activeTrackId,
  filterKinds,
  compact = false,
  onSelectInstance,
  onCreateInstance,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const setTracks = useDawStore((s) => s.setTracks);
  const addInstrumentTrack = useDawStore((s) => s.addInstrumentTrack);
  const removeTrack = useDawStore((s) => s.removeTrack);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const [menuOpen, setMenuOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [page, setPage] = useState(0);

  const instances = useMemo(() => {
    return tracks.filter((t) => {
      const kind = resolveTrackInstrumentKind(t);
      if (!kind) return false;
      if (filterKinds && filterKinds.length > 0 && !filterKinds.includes(kind)) return false;
      return true;
    });
  }, [tracks, filterKinds]);

  const currentId = activeTrackId || selectedTrackId;
  const perPage = compact ? 3 : 5;
  const pageCount = Math.max(1, Math.ceil(instances.length / perPage));
  const safePage = Math.max(0, Math.min(page, pageCount - 1));
  const visible = instances.slice(safePage * perPage, (safePage + 1) * perPage);

  const commitRename = (trackId: string) => {
    const trimmed = renameDraft.trim();
    if (trimmed) {
      pushHistory();
      const latest = useDawStore.getState().tracks;
      setTracks(latest.map((t) => (t.id === trackId ? { ...t, name: trimmed } : t)));
    }
    setRenamingId(null);
    setRenameDraft('');
  };

  const handleCreate = (kind: InstrumentKind) => {
    const created = addInstrumentTrack(kind);
    setSelectedTrackId(created.id);
    setMenuOpen(false);
    setConfirmDeleteId(null);
    onCreateInstance?.(created);
    onSelectInstance?.(created);
  };

  const handleDelete = (trackId: string) => {
    if (confirmDeleteId !== trackId) {
      setConfirmDeleteId(trackId);
      return;
    }
    pushHistory();
    removeTrack(trackId);
    setConfirmDeleteId(null);
    const remaining = useDawStore
      .getState()
      .tracks.filter((t) => resolveTrackInstrumentKind(t) !== null);
    if (remaining[0]) {
      setSelectedTrackId(remaining[0].id);
      onSelectInstance?.(remaining[0]);
    }
  };

  const createChoices = filterKinds?.length
    ? INSTANCE_CREATE_OPTIONS.filter((opt) => filterKinds.includes(opt.kind))
    : INSTANCE_CREATE_OPTIONS;

  return (
    <div
      className={`wb-inst-switcher ${compact ? 'is-compact' : ''}`}
      role="tablist"
      aria-label="Instrument instances"
    >
      {visible.map((inst) => {
        const isActive = inst.id === currentId;
        const isRenaming = renamingId === inst.id;
        const isConfirming = confirmDeleteId === inst.id;
        const kind = resolveTrackInstrumentKind(inst);
        const synthDev = (inst.devices ?? []).find((d) => isSynthPluginDevice(d));
        const synthPatch =
          typeof synthDev?.params?.patchId === 'string'
            ? synthDev.params.patchId
            : synthDev?.params?.['0'] === 2
              ? 'wavetable'
              : synthDev?.params?.['0'] === 1
                ? 'rhodes'
                : synthDev
                  ? 'synth'
                  : null;
        const subTag =
          kind === 'keys' && synthPatch
            ? synthPatch.split('_').join(' ')
            : kind === 'drums'
              ? '16-Pad'
              : kind === 'sampler' && inst.samplerZones?.length
                ? `${inst.samplerZones.length} Zones`
                : null;

        if (isRenaming) {
          return (
            <div key={inst.id} className="wb-inst-switcher-pill is-active is-editing">
              <input
                type="text"
                className="wb-inst-rename-input"
                value={renameDraft}
                aria-label="Rename instrument instance"
                autoFocus
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={() => commitRename(inst.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitRename(inst.id);
                  if (e.key === 'Escape') {
                    setRenamingId(null);
                    setRenameDraft('');
                  }
                }}
              />
              <button
                type="button"
                className="wb-inst-pill-icon-btn"
                aria-label="Confirm rename"
                onMouseDown={(e) => {
                  e.preventDefault();
                  commitRename(inst.id);
                }}
              >
                <Check size={10} />
              </button>
            </div>
          );
        }

        return (
          <div
            key={inst.id}
            className={`wb-inst-switcher-pill ${isActive ? 'is-active' : ''}`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={isActive}
              className="wb-inst-pill-main"
              onClick={() => {
                setSelectedTrackId(inst.id);
                setConfirmDeleteId(null);
                onSelectInstance?.(inst);
              }}
              onDoubleClick={() => {
                setRenamingId(inst.id);
                setRenameDraft(inst.name);
              }}
            >
              <span className="wb-inst-pill-name">{inst.name}</span>
              {!compact && subTag && <span className="wb-inst-pill-sub">· {subTag}</span>}
            </button>
            {isActive && (
              <>
                <Tooltip title={`Rename ${inst.name}`}>
                  <button
                    type="button"
                    className="wb-inst-pill-icon-btn"
                    aria-label={`Rename ${inst.name}`}
                    onClick={() => {
                      setRenamingId(inst.id);
                      setRenameDraft(inst.name);
                    }}
                  >
                    <Pencil size={10} />
                  </button>
                </Tooltip>
                {instances.length > 1 && (
                  <Tooltip title={isConfirming ? 'Click again to delete' : `Delete ${inst.name}`}>
                    <button
                      type="button"
                      className={`wb-inst-pill-icon-btn ${isConfirming ? 'is-danger' : ''}`}
                      aria-label={isConfirming ? `Confirm delete ${inst.name}` : `Delete ${inst.name}`}
                      onClick={() => handleDelete(inst.id)}
                    >
                      {isConfirming ? 'DEL?' : <Trash2 size={10} />}
                    </button>
                  </Tooltip>
                )}
              </>
            )}
          </div>
        );
      })}

      {pageCount > 1 && (
        <div className="wb-chain-pager">
          <button
            type="button"
            className="wb-chain-page-btn"
            disabled={safePage <= 0}
            aria-label="Previous instruments"
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            <ChevronLeft size={10} />
          </button>
          <span className="wb-pager-txt">
            {safePage + 1}/{pageCount}
          </span>
          <button
            type="button"
            className="wb-chain-page-btn"
            disabled={safePage >= pageCount - 1}
            aria-label="Next instruments"
            onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
          >
            <ChevronRight size={10} />
          </button>
        </div>
      )}

      <div className="wb-inst-new-wrap">
        {createChoices.length === 1 ? (
          <Tooltip title={`New ${createChoices[0].label}`}>
            <button
              type="button"
              className="wb-btn-xs is-cyan wb-inst-new-btn"
              onClick={() => handleCreate(createChoices[0].kind)}
            >
              <Plus size={11} />
              <span>New</span>
            </button>
          </Tooltip>
        ) : (
          <>
            <Tooltip title="Add New Instrument Instance">
              <button
                type="button"
                className={`wb-btn-xs is-cyan wb-inst-new-btn ${menuOpen ? 'active' : ''}`}
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
              >
                <Plus size={11} />
                <span>New</span>
              </button>
            </Tooltip>
            {menuOpen && (
              <div className="wb-inst-new-menu" role="menu" aria-label="Create instrument">
                {createChoices.map((opt) => (
                  <button
                    key={opt.kind}
                    type="button"
                    role="menuitem"
                    className="wb-preset-pill"
                    onClick={() => handleCreate(opt.kind)}
                  >
                    + {opt.short}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export interface EmptyInstrumentCardProps {
  classPrefix: 'pianoroll' | 'sequencer' | 'strudel' | 'sampler' | 'vocal';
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
        <Tooltip title={fullLabel} description={description}>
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
        </Tooltip>
      </div>
    </div>
  );
};

export interface ActiveInstrumentRowProps {
  classPrefix: 'pianoroll' | 'sequencer' | 'strudel' | 'sampler' | 'vocal';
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
    <Tooltip
      title={title}
      description={summary}
      className="daw-empty-desc-wrap wb-inst-desc-wrap"
    >
      <p className="wb-inst-desc">{summary}</p>
    </Tooltip>
    <div className="wb-inst-actions">
      {previewAction}
      <Tooltip title={ctaFull} description={`Open ${title} editor`}>
        <Button size="sm" variant="secondary" className="wb-inst-cta" onClick={onOpen}>
          <span className="daw-create-label-full">{ctaFull}</span>
          <span className="daw-create-label-short">{ctaShort}</span>
        </Button>
      </Tooltip>
    </div>
  </div>
);

export type ModalTab = 'keys' | 'drums' | 'sampler' | 'vocal' | 'pattern';

const MODAL_TAB_ITEMS: ReadonlyArray<{ id: ModalTab; label: string }> = [
  { id: 'keys', label: 'KEYS' },
  { id: 'drums', label: 'DRUMS' },
  { id: 'sampler', label: 'SAMPLER' },
  { id: 'vocal', label: 'VOCAL' },
  { id: 'pattern', label: 'PATTERN' },
];

const modalSwitchListeners = new Set<(tab: ModalTab) => void>();

export function requestInstrumentModal(tab: ModalTab): void {
  for (const listener of modalSwitchListeners) {
    try {
      listener(tab);
    } catch (err) {
      console.warn('[InstrumentModalTabs] switch listener failed:', err);
    }
  }
}

export function useModalTabSwitch(tab: ModalTab, setOpen: (open: boolean) => void): void {
  useEffect(() => {
    const handler = (target: ModalTab) => {
      setOpen(target === tab);
    };
    modalSwitchListeners.add(handler);
    return () => {
      modalSwitchListeners.delete(handler);
    };
  }, [tab, setOpen]);
}

export const InstrumentModalTabs: React.FC<{
  active: ModalTab;
  onSelect?: (tab: ModalTab) => void;
}> = ({ active, onSelect }) => {
  return (
    <div
      className="wb-inst-modal-tabs"
      data-instrument-modal={active}
      role="tablist"
      aria-label="Instrument workspace"
    >
      {MODAL_TAB_ITEMS.map((item) => {
        const isActive = item.id === active;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            className={`wb-inst-modal-tab ${isActive ? 'active' : ''}`}
            onClick={() => {
              if (isActive) return;
              onSelect?.(item.id);
              requestInstrumentModal(item.id);
            }}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
};

export interface UseInstrumentModalOptions {
  tool: 'pianoroll' | 'sequencer' | 'strudel';
  ownerId: 'keys' | 'drums' | 'code';
  modalTab?: ModalTab;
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
  modalTab,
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

  const inferredTab: ModalTab =
    modalTab ??
    (tool === 'pianoroll' ? 'keys' : tool === 'sequencer' ? 'drums' : 'pattern');

  useModalTabSwitch(inferredTab, setIsModalOpen);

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
