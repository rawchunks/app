import React, { useRef } from 'react';
import {
  Code,
  Drum,
  Key as KeyIcon,
  Layers,
  Music,
  Play,
  Plus,
  Sparkles,
  Split,
  Square,
} from 'lucide-react';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { dawEngine } from '@/lib/daw/engine';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';
import { useDawStore } from '@/lib/daw/store';
import { interval, mounted, preview, taskBadgeLabel, taskLabel } from '@/lib/daw/takes';
import type { DAWTrack, Take, TrackType } from '@/lib/daw/types';
import type { Task } from '@/lib/schema';
import { Clip } from '../clip/clip';
import { Notes } from '../notes';
import { BoardPlayheadLine } from './chrome';

export const MAX_VISIBLE_SQUARES = 3;

export type MatrixEntry =
  | { kind: 'lane'; id: string; track: DAWTrack }
  | {
      kind: 'category';
      id: string;
      category: string;
      catTakes: Take[];
      take: Take;
    };

export interface AddLanePopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddTrack?: (type: TrackType) => void;
  onOpenTool?: (
    tool: 'studio' | 'mixer' | 'keys' | 'drums' | 'strudel' | 'dsp' | 'sample' | 'history',
    studioTask?: Task,
  ) => void;
  label?: string;
  className?: string;
}

export const AddLanePopover: React.FC<AddLanePopoverProps> = ({
  open,
  onOpenChange,
  onAddTrack,
  onOpenTool,
  label,
  className = '',
}) => {
  const addBtnRef = useRef<HTMLButtonElement | null>(null);

  return (
    <div className="board-add-dropdown" onClick={(e) => e.stopPropagation()}>
      <Tooltip
        title="Add Lane / Tool"
        description="Add an instrument lane or open a generator tool"
      >
        <button
          ref={addBtnRef}
          type="button"
          data-guide="board.add-track"
          className={`c1-btn ${label ? 'c1-btn-sm c1-btn-green' : 'c1-btn-xs'} board-add-trigger ${open ? 'active' : ''} ${className}`.trim()}
          onClick={() => onOpenChange(!open)}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label="Add track or tool"
        >
          <Plus size={11} />
          {label && <span>{label}</span>}
        </button>
      </Tooltip>

      <Popover
        open={open}
        onClose={() => onOpenChange(false)}
        anchorRef={addBtnRef}
        placement="bottom"
        align="start"
        mobileSheet
        sheetTitle="ADD LANE / TOOL"
        guideAnchor="board.add-menu"
        className="board-add-menu"
        role="menu"
        ariaLabel="Add lane or tool"
      >
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onOpenTool?.('studio', 'lego');
          }}
        >
          <Sparkles size={12} />
          <span>AI LAYER</span>
        </button>
        <hr className="board-add-menu-divider" />
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onAddTrack?.('pianoroll');
          }}
        >
          <KeyIcon size={12} />
          <span>KEYS SYNTH</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onAddTrack?.('sequencer');
          }}
        >
          <Drum size={12} />
          <span>DRUM SEQ</span>
        </button>
        <hr className="board-add-menu-divider" />
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onAddTrack?.('sample');
          }}
        >
          <Music size={12} />
          <span>SAMPLER</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onAddTrack?.('strudel');
          }}
        >
          <Code size={12} />
          <span>PATTERN CODE</span>
        </button>
      </Popover>
    </div>
  );
};

export interface StemMatrixProps {
  visibleEntries: readonly MatrixEntry[];
  vaultEntries: readonly MatrixEntry[];
  focusId: string;
  focusCategory: string | null;
  hasExtractedStems: boolean;
  isSeparating: boolean;
  totalDuration: number;
  playingTakeId: string | null;
  isVaultOpen: boolean;
  onVaultOpenChange: (open: boolean) => void;
  onSelectTrack?: (trackId: string) => void;
  onIsolateStems?: () => void;
  onExpandMaster: () => void;
  onFocusCategoryTake: (category: string, take: Take) => void;
  onSwapCategoryTake: (category: string, take: Take, catTakes: Take[]) => void;
  onAuditionCategoryTake: (take: Take) => void;
}

export const StemMatrix: React.FC<StemMatrixProps> = ({
  visibleEntries,
  vaultEntries,
  focusId,
  focusCategory,
  hasExtractedStems,
  isSeparating,
  totalDuration,
  playingTakeId,
  isVaultOpen,
  onVaultOpenChange,
  onSelectTrack,
  onIsolateStems,
  onExpandMaster,
  onFocusCategoryTake,
  onSwapCategoryTake,
  onAuditionCategoryTake,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const takes = useDawStore((s) => s.takes);
  const bpm = useDawStore((s) => s.bpm);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const operations = useDawStore((s) => s.operations);
  const vaultBtnRef = useRef<HTMLButtonElement | null>(null);

  const activeOperations = operations.filter((operation) => operation.status !== 'error');

  const renderMatrixSquare = (entry: MatrixEntry, inVault = false) => {
    if (entry.kind === 'lane') {
      const trackItem = entry.track;
      const isFocused = focusId === trackItem.id;
      const brandColor = getStemColor(trackItem.name);
      const clip = trackItem.clips[0];
      const anySoloed = tracks.some((t) => t.solo);
      const isLaneMounted = trackItem.mounted !== false && !trackItem.muted;
      const isTrackPlaying =
        isPlaying &&
        (playingTakeId === trackItem.id ||
          (!playingTakeId && isLaneMounted && (!anySoloed || trackItem.solo)));
      const isSynthTrack =
        trackItem.type === 'pianoroll' ||
        trackItem.type === 'sequencer' ||
        trackItem.type === 'strudel';

      return (
        <div
          key={`${inVault ? 'vault' : 'matrix'}-lane-${trackItem.id}`}
          data-track-id={!isFocused ? trackItem.id : undefined}
          data-matrix-id={trackItem.id}
          className={`board-mini-square ${inVault ? 'in-vault' : ''} ${isFocused ? 'is-selected' : ''} ${!isLaneMounted ? 'is-muted' : ''} ${trackItem.solo ? 'is-solo' : ''} ${isTrackPlaying ? 'is-playing' : ''}`}
          style={{ '--track-color': brandColor } as React.CSSProperties}
          role="button"
          tabIndex={0}
          aria-label={`Focus ${trackItem.name} lane`}
          aria-pressed={isFocused}
          onClick={() => {
            onVaultOpenChange(false);
            onSelectTrack?.(trackItem.id);
            dawEngine.auditionTrack(trackItem.id);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onVaultOpenChange(false);
              onSelectTrack?.(trackItem.id);
              dawEngine.auditionTrack(trackItem.id);
            }
          }}
        >
          <div className="board-mini-square-top">
            <span
              className="board-track-badge board-badge-track board-track-badge-colored"
              style={{ '--track-color': brandColor } as React.CSSProperties}
            >
              {formatTrackBadgeCode(trackItem)}
            </span>
            <button
              type="button"
              className={`board-mini-square-play ${isTrackPlaying ? 'active playing' : ''}`}
              aria-label={isTrackPlaying ? `Stop ${trackItem.name}` : `Audition ${trackItem.name}`}
              onClick={(e) => {
                e.stopPropagation();
                if (isTrackPlaying) {
                  dawEngine.pauseTransport();
                } else {
                  onSelectTrack?.(trackItem.id);
                  dawEngine.auditionTrack(trackItem.id);
                }
              }}
            >
              {isTrackPlaying ? <Square size={10} /> : <Play size={10} />}
            </button>
          </div>
          <div className="board-mini-square-wave">
            {isSynthTrack ? (
              <Notes track={trackItem} bpm={bpm} duration={totalDuration} color={brandColor} />
            ) : trackItem.clips.some((c) => Boolean(c.url)) ? (
              trackItem.clips
                .filter((c) => Boolean(c.url))
                .map((c) => (
                  <div
                    key={c.id}
                    className="board-clip-container"
                    style={
                      {
                        '--start-pct': `${(c.startTime / totalDuration) * 100}%`,
                        '--width-pct': `${(c.duration / totalDuration) * 100}%`,
                      } as React.CSSProperties
                    }
                  >
                    <Clip clip={c} color={brandColor} />
                  </div>
                ))
            ) : clip && clip.url ? (
              <Clip clip={clip} color={brandColor} />
            ) : null}
            <BoardPlayheadLine totalDuration={totalDuration} />
          </div>
        </div>
      );
    }

    const { category, catTakes, take } = entry;
    const isFocused = focusCategory === category;
    const categoryTitle = taskLabel(category);
    const categoryCode = taskBadgeLabel(category);
    const isTakeMounted = catTakes.some((t) => mounted(t, tracks, takes));
    const isTakePlaying =
      isPlaying &&
      (catTakes.some((t) => playingTakeId === t.id) || (!playingTakeId && isTakeMounted));
    const takeRange = interval(take, totalDuration || 60);

    return (
      <div
        key={`${inVault ? 'vault' : 'matrix'}-cat-${category}`}
        data-guide="board.take-display"
        data-guide-entity={take.id}
        data-track-id={!isFocused ? take.id : undefined}
        data-matrix-id={`cat-${category}`}
        className={`board-mini-square is-take ${inVault ? 'in-vault' : ''} ${isFocused ? 'is-selected' : ''} ${isTakeMounted ? 'is-mounted' : ''} ${isTakePlaying ? 'is-playing' : ''}`}
        style={{ '--track-color': isTakeMounted ? '#00ff41' : '#00ccff' } as React.CSSProperties}
        role="button"
        tabIndex={0}
        aria-label={`Focus ${categoryTitle} Take #${take.take_number}`}
        aria-pressed={isFocused}
        onClick={() => {
          onVaultOpenChange(false);
          onFocusCategoryTake(category, take);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onVaultOpenChange(false);
            onFocusCategoryTake(category, take);
          }
        }}
      >
        <div className="board-mini-square-top">
          <div className="board-mini-square-badges">
            <span
              className={`board-track-badge board-badge-track board-track-badge-category ${isTakeMounted ? 'active' : ''}`}
            >
              {categoryCode}
            </span>
            <div className="board-mini-category-takes">
              {catTakes.map((t) => {
                const isActiveTakeInCat = t.id === take.id;
                const isThisMounted = mounted(t, tracks, takes);
                return (
                  <button
                    key={t.id}
                    type="button"
                    aria-label={`Select ${categoryTitle} #${t.take_number}`}
                    aria-pressed={isActiveTakeInCat}
                    className={`board-take-badge-pill board-badge-sub ${isActiveTakeInCat ? 'selected' : ''} ${isThisMounted ? 'mix-active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onVaultOpenChange(false);
                      onSwapCategoryTake(category, t, catTakes);
                    }}
                  >
                    #{t.take_number}
                  </button>
                );
              })}
            </div>
          </div>
          <button
            type="button"
            className={`board-mini-square-play ${isTakePlaying ? 'active playing' : ''}`}
            aria-label={
              isTakePlaying
                ? `Stop Take #${take.take_number}`
                : `Audition Take #${take.take_number}`
            }
            onClick={(e) => {
              e.stopPropagation();
              if (isTakePlaying) {
                dawEngine.pauseTransport();
              } else {
                onAuditionCategoryTake(take);
              }
            }}
          >
            {isTakePlaying ? <Square size={10} /> : <Play size={10} />}
          </button>
        </div>
        <div className="board-mini-square-wave">
          {take.url && (
            <div
              className="board-clip-container"
              style={
                {
                  '--start-pct': `${(takeRange.start / totalDuration) * 100}%`,
                  '--width-pct': `${((takeRange.end - takeRange.start) / totalDuration) * 100}%`,
                } as React.CSSProperties
              }
            >
              <Clip
                clip={{
                  id: take.id,
                  name: `Take #${take.take_number}`,
                  url: take.url,
                  startTime: takeRange.start,
                  duration: Math.max(0.5, takeRange.end - takeRange.start),
                  offset: preview(take).start,
                }}
                color={isTakeMounted ? '#00ff41' : '#00ccff'}
              />
            </div>
          )}
          <BoardPlayheadLine totalDuration={totalDuration} />
        </div>
      </div>
    );
  };

  return (
    <div
      data-guide="board.stems"
      className="board-stems-card"
      role="group"
      tabIndex={-1}
      aria-label="Stems Matrix"
    >
      <div
        data-guide="board.takes-status"
        tabIndex={-1}
        aria-label="Takes and lanes"
        className={`board-stage-matrix${!hasExtractedStems && visibleEntries.length === 0 && activeOperations.length === 0 ? ' is-empty-stems' : ''}`}
      >
        {visibleEntries.map((entry) => renderMatrixSquare(entry, false))}

        {!hasExtractedStems && visibleEntries.length < MAX_VISIBLE_SQUARES && (
          <button
            type="button"
            className="board-mini-square board-extract-cta"
            disabled={isSeparating}
            onClick={() => {
              onExpandMaster();
              onIsolateStems?.();
            }}
          >
            <Split size={14} />
            <span>{isSeparating ? 'SPLITTING...' : 'SPLIT STEMS'}</span>
          </button>
        )}

        {vaultEntries.length > 0 && (
          <div className="board-vault-wrap">
            <Tooltip
              title="Track & Take Vault"
              description={`View ${vaultEntries.length} more stems and session takes`}
            >
              <button
                ref={vaultBtnRef}
                type="button"
                className={`board-vault-trigger ${isVaultOpen ? 'active' : ''}`}
                aria-label={`Open track vault (${vaultEntries.length} more)`}
                aria-expanded={isVaultOpen}
                onClick={(e) => {
                  e.stopPropagation();
                  onVaultOpenChange(!isVaultOpen);
                }}
              >
                <Layers size={13} />
                <span>+{vaultEntries.length}</span>
              </button>
            </Tooltip>

            <Popover
              open={isVaultOpen}
              onClose={() => onVaultOpenChange(false)}
              anchorRef={vaultBtnRef}
              placement="top"
              align="end"
              mobileSheet
              sheetTitle={`OTHER STEMS & TAKES (${vaultEntries.length})`}
              guideAnchor="board.take-vault"
              className="board-vault-popover is-open"
              role="dialog"
              ariaLabel="Overflow Track and Take Vault"
            >
              <div className="board-vault-header">
                <span>OTHER STEMS &amp; TAKES ({vaultEntries.length})</span>
              </div>
              <div className="board-vault-grid">
                {vaultEntries.map((entry) => renderMatrixSquare(entry, true))}
              </div>
            </Popover>
          </div>
        )}

        {activeOperations.map((operation) => (
          <div
            key={operation.id}
            className="board-mini-square board-operation"
            role="status"
            aria-live="polite"
          >
            <span>{taskLabel(operation.task)}</span>
            <span>
              {operation.status === 'submitting'
                ? 'SUBMITTING'
                : operation.status === 'pending'
                  ? 'QUEUED'
                  : operation.status.toUpperCase()}
              {operation.progress === undefined ? '' : ` ${operation.progress}%`}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};
