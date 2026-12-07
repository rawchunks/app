import React, { useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  GripHorizontal,
  Play,
  Scissors,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { computeClampedHudPosition, type Viewport } from '@/components/wave/geometry';
import { Master } from '@/components/wave/master';
import { useSize } from '@/hooks/use-viewport';
import { dawEngine } from '@/lib/daw/engine';
import { useDawStore } from '@/lib/daw/store';
import { interval, preview, taskLabel, type MasterSegment } from '@/lib/daw/takes';
import {
  isRangeCoveredByIntervals,
  type DAWClip,
  type DAWTrack,
  type Take,
} from '@/lib/daw/types';
import { mmss } from '@/lib/format';
import { Clip } from '../clip/clip';

export interface ExtractedTakeDrag {
  id: string;
  shift: number;
}

export interface ClipDragState {
  trackId: string;
  clipId: string;
  startTime: number;
}

export interface ExtractedTakeInterval {
  start: number;
  end: number;
  overlayTrack: DAWTrack | undefined;
  clip: DAWClip | undefined;
}

export function getExtractedTakeInterval(
  take: Take,
  overlays: readonly DAWTrack[],
  totalDuration: number,
  drag: ExtractedTakeDrag | null,
): ExtractedTakeInterval {
  const overlayTrack = overlays.find((t) => t.id === take.id);
  const clip = overlayTrack?.clips[0];
  if (overlayTrack && clip) {
    const shift =
      drag?.id === overlayTrack.id
        ? drag.shift - (clip.startTime - (clip.origin ?? clip.startTime))
        : 0;
    const start = clip.startTime + shift;
    const end = start + clip.duration;
    return { start, end, overlayTrack, clip };
  }
  const range = interval(take, totalDuration || 60);
  return { start: range.start, end: range.end, overlayTrack: undefined, clip: undefined };
}

export function clearNonMasterSolos(): void {
  const { tracks, updateTrackMixer } = useDawStore.getState();
  tracks.forEach((t) => {
    if (t.id !== 'master' && t.solo) {
      updateTrackMixer(t.id, { solo: false });
    }
  });
}

export function useBackgroundRangeDrag(
  totalDuration: number,
  onClearActiveExtracted: () => void,
) {
  const setSelection = useDawStore((s) => s.setSelection);
  const dragRef = useRef<{
    originSec: number;
    startClientX: number;
    width: number;
    rowDur: number;
    moved: boolean;
  } | null>(null);

  return (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (
      target?.closest(
        'button, input, a, .board-segment-hud, .waveform-selection, .board-clip-container, .stem-clip-waveform-container, .waveform-box, .board-embedded-horizon, .clip-sculpt-toolbar, .waveform-mode-toolbar, .board-overlay',
      )
    ) {
      return;
    }
    const laneEl = e.currentTarget;
    const rect = laneEl.getBoundingClientRect();
    if (rect.width <= 0) return;
    const safeDur = Math.max(totalDuration, 1);
    const originRatio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const originSec = originRatio * safeDur;
    dragRef.current = {
      originSec,
      startClientX: e.clientX,
      width: rect.width,
      rowDur: safeDur,
      moved: false,
    };
    const onMove = (ev: PointerEvent) => {
      const st = dragRef.current;
      if (!st) return;
      if (!st.moved && Math.abs(ev.clientX - st.startClientX) < 5) return;
      st.moved = true;
      const curRatio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, st.width)));
      const curSec = curRatio * st.rowDur;
      const start = Math.max(0, Math.min(st.originSec, curSec));
      const end = Math.min(st.rowDur, Math.max(st.originSec, curSec));
      if (end - start >= 0.25) {
        onClearActiveExtracted();
        setSelection({
          start: Number(start.toFixed(2)),
          end: Number(end.toFixed(2)),
        });
      }
    };
    const onUp = () => {
      dragRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };
}

export interface MasterDentsProps {
  variant: 'horizon' | 'stage';
  allExtractedTakes: readonly Take[];
  overlays: readonly DAWTrack[];
  totalDuration: number;
  drag: ExtractedTakeDrag | null;
  activeExtractedTakeId: string | null;
  isMasterFocused: boolean;
  onFocusDent: (take: Take, overlayTrack: DAWTrack | undefined) => void;
}

export const MasterDents: React.FC<MasterDentsProps> = ({
  variant,
  allExtractedTakes,
  overlays,
  totalDuration,
  drag,
  activeExtractedTakeId,
  isMasterFocused,
  onFocusDent,
}) => {
  if (allExtractedTakes.length === 0) return null;
  const safeDur = Math.max(totalDuration, 1);
  const sortedDents = allExtractedTakes
    .map((take) => {
      const { start, end, overlayTrack } = getExtractedTakeInterval(
        take,
        overlays,
        totalDuration,
        drag,
      );
      const leftPct = Math.max(0, Math.min(99, (start / safeDur) * 100));
      const widthPct = Math.max(0.8, Math.min(100 - leftPct, ((end - start) / safeDur) * 100));
      return { take, start, end, overlayTrack, leftPct, widthPct };
    })
    .sort((a, b) => a.leftPct - b.leftPct || a.take.take_number - b.take.take_number);
  const seenLeftPcts: number[] = [];

  return (
    <div
      className={`board-sc-dents is-${variant}`}
      aria-label="Extracted take markers"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {sortedDents.map(({ take, start, end, overlayTrack, leftPct, widthPct }, orderIdx) => {
        const stackIdx = seenLeftPcts.filter((p) => Math.abs(p - leftPct) < 2.2).length;
        seenLeftPcts.push(leftPct);
        const isTakeColored = Boolean(overlayTrack && !overlayTrack.muted);
        const isSelectedDent = activeExtractedTakeId === take.id && isMasterFocused;
        const dentColor = overlayTrack?.color || (isTakeColored ? '#00ff41' : '#00f0ff');
        return (
          <Tooltip
            key={`dent-${variant}-${take.id}`}
            title={`${taskLabel(take.task)} #${take.take_number}`}
            description={`[${mmss(start)} ➔ ${mmss(end)}] • Click to select on Master`}
          >
            <button
              type="button"
              className={`board-sc-dent ${isTakeColored ? 'is-colored' : 'is-uncolored'} ${isSelectedDent ? 'is-selected' : ''}`}
              style={
                {
                  '--dent-left': `${leftPct}%`,
                  '--dent-width': `${widthPct}%`,
                  '--dent-color': dentColor,
                  '--dent-stack-idx': stackIdx,
                  '--dent-order-idx': orderIdx,
                } as React.CSSProperties
              }
              aria-label={
                variant === 'stage'
                  ? `Select Take #${take.take_number} section`
                  : `Focus Take #${take.take_number} marker on Master`
              }
              aria-pressed={isSelectedDent}
              onClick={(e) => {
                e.stopPropagation();
                onFocusDent(take, overlayTrack);
              }}
            >
              <span className="board-sc-dent-head">#{take.take_number}</span>
              <span className="board-sc-dent-stem" />
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
};

export interface TakeActionsProps {
  variant: 'hud' | 'header';
  take: Take;
  allExtractedTakes: readonly Take[];
  overlays: readonly DAWTrack[];
  totalDuration: number;
  drag: ExtractedTakeDrag | null;
  isPlayingTarget: boolean;
  onPlayHeader?: () => void;
  onSelectActiveExtracted?: (takeId: string | null | false) => void;
  onSelectMaster?: () => void;
  onDismiss?: () => void;
}

export const TakeActions: React.FC<TakeActionsProps> = ({
  variant,
  take,
  allExtractedTakes,
  overlays,
  totalDuration,
  drag,
  isPlayingTarget,
  onPlayHeader,
  onSelectActiveExtracted,
  onSelectMaster,
  onDismiss,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const originals = useDawStore((s) => s.originals);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const pendingTake = useDawStore((s) => s.pendingTake);
  const setSelection = useDawStore((s) => s.setSelection);
  const toggleTake = useDawStore((s) => s.toggleTake);
  const toggleOriginal = useDawStore((s) => s.toggleOriginal);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const mergeTakes = useDawStore((s) => s.mergeTakes);
  const deleteTake = useDawStore((s) => s.deleteTake);

  const [isTakesSheetOpen, setIsTakesSheetOpen] = useState(false);
  const takesSheetBtnRef = useRef<HTMLButtonElement | null>(null);

  const { start, end, overlayTrack } = getExtractedTakeInterval(
    take,
    overlays,
    totalDuration,
    drag,
  );
  const originalEnabled = !isRangeCoveredByIntervals(originals, start, end);
  const isCurrentActive = Boolean(overlayTrack && !overlayTrack.muted);
  const isTakeSolo = Boolean(overlayTrack?.solo);

  const overlappingTakes = allExtractedTakes.filter((t) => {
    if (t.id === take.id) return true;
    const r = getExtractedTakeInterval(t, overlays, totalDuration, drag);
    return r.start < end - 0.05 && r.end > start + 0.05;
  });
  const overlappingActiveIds = overlappingTakes
    .map((t) => tracks.find((tr) => tr.id === t.id && tr.activeTakeId === t.id))
    .filter((tr): tr is NonNullable<typeof tr> => Boolean(tr && !tr.muted && tr.mounted !== false))
    .map((tr) => tr.id);

  const handlePlay = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (isPlayingTarget) {
      dawEngine.pauseTransport();
      return;
    }
    if (variant === 'header' && onPlayHeader) {
      onPlayHeader();
      return;
    }
    let activeIds = [...overlappingActiveIds];
    if (!originalEnabled && activeIds.length === 0) {
      if (!overlayTrack) {
        await toggleTake(take.id);
      } else {
        updateTrackMixer(overlayTrack.id, { muted: false });
      }
      activeIds = [take.id];
    }
    const layerIds = [...(originalEnabled ? ['master'] : []), ...activeIds];
    const finalLayers = layerIds.length > 0 ? layerIds : ['master'];
    void dawEngine
      .auditionLayer(finalLayers, start, end)
      .catch((error) =>
        toast.error(error instanceof Error ? error.message : 'Could not play the section'),
      );
  };

  const isHud = variant === 'hud';
  const shouldSyncAudio = isHud ? isPlayingTarget : isPlaying;

  const handleToggleOriginal = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isHud && isTakeSolo && overlayTrack) {
      updateTrackMixer(overlayTrack.id, { solo: false });
    }
    const nextOriginal = !originalEnabled;
    toggleOriginal({ start, end });

    let activeIds = isHud
      ? [...overlappingActiveIds]
      : isCurrentActive && overlayTrack
        ? [overlayTrack.id]
        : [];
    if (!nextOriginal && activeIds.length === 0) {
      if (!overlayTrack) {
        await toggleTake(take.id);
      } else {
        updateTrackMixer(overlayTrack.id, { muted: false });
      }
      activeIds = [take.id];
    }
    if (shouldSyncAudio) {
      const nextLayers = [...(nextOriginal ? ['master'] : []), ...activeIds];
      if (nextLayers.length > 0) {
        dawEngine.updateAuditionLayers(nextLayers);
      }
    }
  };

  const handleToggleTakeChoice = async (
    choiceTake: Take,
    choiceOverlay: DAWTrack | undefined,
    e: React.MouseEvent<HTMLButtonElement>,
  ) => {
    e.stopPropagation();
    if (isHud) {
      onSelectActiveExtracted?.(choiceTake.id);
    }
    const baseIds = isHud ? overlappingActiveIds : [];

    if (!choiceOverlay) {
      await toggleTake(choiceTake.id);
      if (shouldSyncAudio) {
        const nextOrigOn = isHud
          ? !isRangeCoveredByIntervals(useDawStore.getState().originals, start, end)
          : originalEnabled;
        const nextIds = Array.from(new Set([...baseIds, choiceTake.id]));
        dawEngine.updateAuditionLayers([...(nextOrigOn ? ['master'] : []), ...nextIds]);
      }
      return;
    }

    const nextMuted = !choiceOverlay.muted;
    updateTrackMixer(choiceOverlay.id, { muted: nextMuted });
    const nextIds = nextMuted
      ? baseIds.filter((id) => id !== choiceOverlay.id)
      : Array.from(new Set([...baseIds, choiceOverlay.id]));
    let nextOriginal = originalEnabled;
    if (nextMuted && nextIds.length === 0 && !originalEnabled) {
      toggleOriginal({ start, end });
      nextOriginal = true;
    }
    if (shouldSyncAudio) {
      const nextLayers = [...(nextOriginal ? ['master'] : []), ...nextIds];
      if (nextLayers.length > 0) {
        dawEngine.updateAuditionLayers(nextLayers);
      }
    }
  };

  const handleSoloTake = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    let overlay = overlayTrack;
    if (!overlay) {
      await toggleTake(take.id);
      overlay = useDawStore.getState().tracks.find((t) => t.id === take.id);
    }
    if (overlay) {
      const nextSolo = !overlay.solo;
      updateTrackMixer(overlay.id, { solo: nextSolo, muted: false });
      if (isPlaying) {
        const nextLayers = nextSolo
          ? [overlay.id]
          : [...(originalEnabled ? ['master'] : []), overlay.id];
        dawEngine.updateAuditionLayers(nextLayers);
      }
    }
  };

  const handleMerge = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const latestTracks = useDawStore.getState().tracks;
    let mergeIds = overlappingTakes
      .map((t) => latestTracks.find((tr) => tr.id === t.id && tr.activeTakeId === t.id))
      .filter((tr): tr is NonNullable<typeof tr> => Boolean(tr && !tr.muted && tr.mounted !== false))
      .map((tr) => tr.id);
    if (mergeIds.length === 0 && !overlayTrack) {
      await toggleTake(take.id);
      mergeIds = [take.id];
    }
    if (mergeIds.length === 0) {
      toast.error('Select at least one layer to merge');
      return;
    }
    const mergedRanges = mergeIds.flatMap((id) => {
      const tr = useDawStore.getState().tracks.find((item) => item.id === id);
      if (tr?.clips.length) {
        return tr.clips.map((c) => ({ start: c.startTime, end: c.startTime + c.duration }));
      }
      return [{ start, end }];
    });
    const mergeRegion = {
      start: Math.min(start, ...mergedRanges.map((r) => r.start)),
      end: Math.max(end, ...mergedRanges.map((r) => r.end)),
    };
    await mergeTakes(mergeIds, mergeRegion);
  };

  const choicesToRender = isHud ? overlappingTakes : [take];
  const orgPressed = isHud ? originalEnabled : originalEnabled && !isTakeSolo;

  return (
    <>
      <div
        data-guide={isHud ? 'board.take-comparison' : undefined}
        data-guide-entity={isHud ? take.id : undefined}
        className="board-overlay-player"
      >
        <Tooltip
          title={
            isHud
              ? isPlayingTarget
                ? 'Stop section'
                : 'Play section'
              : isPlayingTarget
                ? 'Stop playback'
                : 'Play take with Master'
          }
          description={
            isHud
              ? `Play [${mmss(start)} – ${mmss(end)}] with selected ORG / TK#${take.take_number} layers`
              : `Preview Take #${take.take_number} with Master (ORG/TK#${take.take_number})`
          }
        >
          <button
            type="button"
            className={`${isHud ? 'board-sc-hud-btn' : 'board-btn-mini'} play ${isPlayingTarget ? 'active playing' : ''}`}
            aria-label={
              isHud
                ? `Play selected audio for Take #${take.take_number}`
                : isPlayingTarget
                  ? `Stop Take #${take.take_number}`
                  : `Play Take #${take.take_number}`
            }
            onClick={(e) => void handlePlay(e)}
          >
            {isPlayingTarget ? <Square size={10} /> : <Play size={10} />}
          </button>
        </Tooltip>

        <div className="board-overlay-choices">
          <Tooltip
            title="Original Master"
            description="Include or silence the original Master recording in this section"
          >
            <button
              type="button"
              className={`board-sc-choice-btn org ${orgPressed ? 'active' : ''}`}
              aria-label={`Original audio for Take #${take.take_number}`}
              aria-pressed={orgPressed}
              onClick={(e) => void handleToggleOriginal(e)}
            >
              ORG
            </button>
          </Tooltip>

          {choicesToRender.map((choiceTake) => {
            const choiceOverlay = tracks.find(
              (t) => t.id === choiceTake.id && t.activeTakeId === choiceTake.id,
            );
            const isChoiceActive = Boolean(choiceOverlay && !choiceOverlay.muted);
            const isCurrentChoice = choiceTake.id === take.id;
            return (
              <Tooltip
                key={choiceTake.id}
                title={
                  isHud
                    ? `Take #${choiceTake.take_number}`
                    : isChoiceActive
                      ? `Unmount Take #${choiceTake.take_number}`
                      : `Mount Take #${choiceTake.take_number}`
                }
                description={`Mount or mute Take #${choiceTake.take_number} on Master`}
              >
                <button
                  type="button"
                  className={`board-sc-choice-btn tk ${isChoiceActive ? 'active' : ''} ${
                    isHud && !isCurrentChoice && allExtractedTakes.length > 2
                      ? 'board-sc-choice-extra'
                      : ''
                  }`.trim()}
                  aria-label={`Take #${choiceTake.take_number} audio`}
                  aria-pressed={isChoiceActive}
                  onClick={(e) => void handleToggleTakeChoice(choiceTake, choiceOverlay, e)}
                >
                  TK#{choiceTake.take_number}
                </button>
              </Tooltip>
            );
          })}

          {!isHud && (
            <Tooltip
              title="Solo Extract"
              description={`Play only Take #${take.take_number} (or together with Master when off)`}
            >
              <button
                type="button"
                className={`board-btn-mini solo ${isTakeSolo ? 'active' : ''}`}
                aria-label={`Solo Take #${take.take_number}`}
                aria-pressed={isTakeSolo}
                onClick={(e) => void handleSoloTake(e)}
              >
                S
              </button>
            </Tooltip>
          )}

          {isHud && allExtractedTakes.length > 2 && (
            <>
              <button
                ref={takesSheetBtnRef}
                type="button"
                className="board-sc-choice-btn board-sc-takes-sheet-trigger"
                aria-label={`Switch extracted take (${allExtractedTakes.length} takes)`}
                aria-expanded={isTakesSheetOpen}
                aria-haspopup="menu"
                onClick={() => setIsTakesSheetOpen((prev) => !prev)}
              >
                <span>TAKES ({allExtractedTakes.length})</span>
                <ChevronDown size={11} />
              </button>
              <Popover
                open={isTakesSheetOpen}
                onClose={() => setIsTakesSheetOpen(false)}
                anchorRef={takesSheetBtnRef}
                placement="top"
                align="center"
                mobileSheet
                sheetTitle={`EXTRACTED TAKES (${allExtractedTakes.length})`}
                className="board-mobile-tools-sheet"
                role="menu"
                ariaLabel="Extracted takes selector"
              >
                <div className="board-mobile-tools-list">
                  {allExtractedTakes.map((tk) => {
                    const tkRange = getExtractedTakeInterval(tk, overlays, totalDuration, drag);
                    const isMountedTk = Boolean(tkRange.overlayTrack && !tkRange.overlayTrack.muted);
                    const isCurrentTk = tk.id === take.id;
                    return (
                      <button
                        key={tk.id}
                        type="button"
                        role="menuitem"
                        className={`board-mobile-tool-item ${isCurrentTk ? 'active' : ''}`}
                        onClick={() => {
                          onSelectActiveExtracted?.(tk.id);
                          setSelection(null);
                          onSelectMaster?.();
                          if (!tkRange.overlayTrack) {
                            void toggleTake(tk.id);
                          } else if (tkRange.overlayTrack.muted) {
                            updateTrackMixer(tkRange.overlayTrack.id, { muted: false });
                          }
                          setIsTakesSheetOpen(false);
                        }}
                      >
                        <span className="board-take-sheet-badge">TK#{tk.take_number}</span>
                        <span className="board-take-sheet-meta">
                          {taskLabel(tk.task)} · {mmss(tkRange.start)}–{mmss(tkRange.end)}
                        </span>
                        {isMountedTk && <Check size={13} />}
                      </button>
                    );
                  })}
                </div>
              </Popover>
            </>
          )}
        </div>
      </div>

      <Tooltip
        title={isHud ? 'Merge into Master' : 'Merge Take'}
        description={
          isHud
            ? overlappingActiveIds.length > 1
              ? `Merge ${overlappingActiveIds.length} selected layers${originalEnabled ? ' + ORG' : ''} into Master`
              : `Merge selected layer${originalEnabled ? ' + ORG' : ''} into Master`
            : `Merge Take #${take.take_number} into Master`
        }
      >
        <button
          type="button"
          data-guide={isHud ? 'board.section-merge' : undefined}
          data-guide-entity={isHud ? take.id : undefined}
          className={isHud ? 'board-sc-hud-btn merge' : 'board-btn-mini active'}
          aria-label={`Merge Take #${take.take_number}`}
          disabled={Boolean(pendingTake)}
          onClick={(e) => void handleMerge(e)}
        >
          <Check size={isHud ? 11 : 10} />
        </button>
      </Tooltip>

      <Tooltip
        title="Delete Take"
        description={
          isHud
            ? `Discard Take #${take.take_number}`
            : `Permanently remove Take #${take.take_number}`
        }
      >
        <button
          type="button"
          className={isHud ? 'board-sc-hud-btn delete' : 'board-btn-mini delete'}
          aria-label={isHud ? `Discard Take #${take.take_number}` : `Delete Take #${take.take_number}`}
          disabled={Boolean(pendingTake)}
          onClick={(e) => {
            e.stopPropagation();
            void deleteTake(take.id);
          }}
        >
          <Trash2 size={isHud ? 11 : 10} />
        </button>
      </Tooltip>

      {isHud && onDismiss && (
        <Tooltip title="Dismiss Take Controls" description="Hide take region controls">
          <button
            type="button"
            className="board-sc-hud-btn clear"
            aria-label={`Clear Take #${take.take_number} controls`}
            onClick={onDismiss}
          >
            <X size={11} />
          </button>
        </Tooltip>
      )}
    </>
  );
};

export interface ExtractedSelectorProps {
  part: 'box' | 'hud';
  activeExtractedTake: Take | null;
  allExtractedTakes: readonly Take[];
  overlays: readonly DAWTrack[];
  totalDuration: number;
  laneWidth: number;
  laneViewport: Viewport;
  drag: ExtractedTakeDrag | null;
  onDragChange: (drag: ExtractedTakeDrag | null) => void;
  isMasterPlaying: boolean;
  selectionMatchesTake: boolean;
  onSelectMaster: () => void;
  onSelectActiveExtracted: (takeId: string | null | false) => void;
}

const ExtractedSelectorHud: React.FC<{
  take: Take;
  allExtractedTakes: readonly Take[];
  overlays: readonly DAWTrack[];
  totalDuration: number;
  laneWidth: number;
  laneViewport: Viewport;
  drag: ExtractedTakeDrag | null;
  startRatio: number;
  endRatio: number;
  selectorColor: string;
  isMasterPlaying: boolean;
  selectionMatchesTake: boolean;
  onSelectMaster: () => void;
  onSelectActiveExtracted: (takeId: string | null | false) => void;
}> = ({
  take,
  allExtractedTakes,
  overlays,
  totalDuration,
  laneWidth,
  laneViewport,
  drag,
  startRatio,
  endRatio,
  selectorColor,
  isMasterPlaying,
  selectionMatchesTake,
  onSelectMaster,
  onSelectActiveExtracted,
}) => {
  const setSelection = useDawStore((s) => s.setSelection);
  const hudRef = useRef<HTMLDivElement | null>(null);
  const { width: selectorHudWidth } = useSize(hudRef);

  const hudPad = laneWidth > 0 && laneWidth <= 640 ? 4 : 8;
  const hudPos = computeClampedHudPosition(
    startRatio,
    endRatio,
    laneWidth,
    selectorHudWidth || 220,
    hudPad,
    laneViewport,
  );
  if (laneWidth > 0 && !hudPos.visible) return null;

  return (
    <div
      ref={hudRef}
      className="board-sc-selector-hud"
      data-multi-takes={allExtractedTakes.length > 2 ? 'true' : undefined}
      style={
        {
          left: `${hudPos.leftPx}px`,
          '--track-color': selectorColor,
        } as React.CSSProperties
      }
      role="toolbar"
      aria-label={`Take #${take.take_number} region controls`}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <TakeActions
        variant="hud"
        take={take}
        allExtractedTakes={allExtractedTakes}
        overlays={overlays}
        totalDuration={totalDuration}
        drag={drag}
        isPlayingTarget={isMasterPlaying}
        onSelectActiveExtracted={onSelectActiveExtracted}
        onSelectMaster={onSelectMaster}
        onDismiss={() => {
          onSelectActiveExtracted(false);
          if (selectionMatchesTake) setSelection(null);
        }}
      />
    </div>
  );
};

export const ExtractedSelector: React.FC<ExtractedSelectorProps> = ({
  part,
  activeExtractedTake,
  allExtractedTakes,
  overlays,
  totalDuration,
  laneWidth,
  laneViewport,
  drag,
  onDragChange,
  isMasterPlaying,
  selectionMatchesTake,
  onSelectMaster,
  onSelectActiveExtracted,
}) => {
  const originals = useDawStore((s) => s.originals);
  const pendingTake = useDawStore((s) => s.pendingTake);
  const moveTake = useDawStore((s) => s.moveTake);
  const toggleTake = useDawStore((s) => s.toggleTake);
  const toggleOriginal = useDawStore((s) => s.toggleOriginal);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);

  const draggingRef = useRef<{
    id: string;
    x: number;
    shift: number;
    width: number;
    baseDuration: number;
    minimum: number;
    maximum: number;
    current: number;
  } | null>(null);
  const didDragRef = useRef(false);

  if (!activeExtractedTake) return null;

  const { start, end, overlayTrack, clip } = getExtractedTakeInterval(
    activeExtractedTake,
    overlays,
    totalDuration,
    drag,
  );
  const safeDur = Math.max(totalDuration, 1);
  const startRatio = start / safeDur;
  const endRatio = end / safeDur;
  const isTakeColored = Boolean(overlayTrack && !overlayTrack.muted);
  const originalEnabled = !isRangeCoveredByIntervals(originals, start, end);
  const selectorColor = overlayTrack?.color || (isTakeColored ? '#00ff41' : '#00f0ff');

  if (part === 'hud') {
    return (
      <ExtractedSelectorHud
        take={activeExtractedTake}
        allExtractedTakes={allExtractedTakes}
        overlays={overlays}
        totalDuration={totalDuration}
        laneWidth={laneWidth}
        laneViewport={laneViewport}
        drag={drag}
        startRatio={startRatio}
        endRatio={endRatio}
        selectorColor={selectorColor}
        isMasterPlaying={isMasterPlaying}
        selectionMatchesTake={selectionMatchesTake}
        onSelectMaster={onSelectMaster}
        onSelectActiveExtracted={onSelectActiveExtracted}
      />
    );
  }

  const isZoomed = laneViewport.zoomFactor > 1.001;
  const rawLeftPct = isZoomed
    ? (startRatio - laneViewport.viewOffset) * laneViewport.zoomFactor * 100
    : Math.max(0, Math.min(99, startRatio * 100));
  const rawRightPct = isZoomed
    ? (endRatio - laneViewport.viewOffset) * laneViewport.zoomFactor * 100
    : Math.min(100, endRatio * 100);
  const leftPct = isZoomed ? Math.max(0, Math.min(100, rawLeftPct)) : rawLeftPct;
  const widthPct = isZoomed
    ? Math.max(0, Math.min(100, rawRightPct) - leftPct)
    : Math.max(1, Math.min(100 - leftPct, ((end - start) / safeDur) * 100));

  if (isZoomed && (rawRightPct < 0 || rawLeftPct > 100 || widthPct <= 0)) return null;

  const previewRange = preview(activeExtractedTake);
  const selectorClip =
    clip ??
    (activeExtractedTake.url
      ? {
          id: activeExtractedTake.id,
          name: `Take #${activeExtractedTake.take_number}`,
          url: activeExtractedTake.url,
          startTime: start,
          duration: Math.max(0.5, end - start),
          offset: previewRange.start,
        }
      : undefined);

  return (
    <div
      className={`board-sc-selector ${isTakeColored ? 'is-colored' : 'is-uncolored'}`}
      style={
        {
          left: `${leftPct}%`,
          width: `${widthPct}%`,
          '--start-pct': `${leftPct}%`,
          '--width-pct': `${widthPct}%`,
          '--track-color': selectorColor,
        } as React.CSSProperties
      }
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="board-sc-selector-region"
        aria-label={`Region selector for Take #${activeExtractedTake.take_number}`}
        aria-pressed={isTakeColored}
        onPointerDown={(event) => {
          if (event.button !== 0 || pendingTake || !overlayTrack || !clip) return;
          event.stopPropagation();
          didDragRef.current = false;
          const width =
            event.currentTarget.closest('.board-track-lane')?.getBoundingClientRect().width || 300;
          const origins = overlayTrack.clips.map((partClip) => partClip.origin ?? partClip.startTime);
          const curShift = clip.startTime - (clip.origin ?? clip.startTime);
          draggingRef.current = {
            id: overlayTrack.id,
            x: event.clientX,
            shift: curShift,
            width,
            baseDuration: totalDuration,
            minimum: -Math.min(...origins),
            maximum: Math.max(totalDuration, 300),
            current: curShift,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!overlayTrack) return;
          const state = draggingRef.current;
          if (
            !state ||
            state.id !== overlayTrack.id ||
            (Math.abs(event.clientX - state.x) < 3 && !didDragRef.current)
          ) {
            return;
          }
          didDragRef.current = true;
          state.current = Math.max(
            state.minimum,
            Math.min(
              state.maximum,
              state.shift + ((event.clientX - state.x) / state.width) * state.baseDuration,
            ),
          );
          onDragChange({ id: state.id, shift: state.current });
        }}
        onPointerUp={(event) => {
          if (!overlayTrack) return;
          const state = draggingRef.current;
          draggingRef.current = null;
          onDragChange(null);
          if (didDragRef.current && state) {
            event.stopPropagation();
            void moveTake(overlayTrack.id, state.current);
            onSelectMaster();
          }
        }}
        onPointerCancel={() => {
          draggingRef.current = null;
          onDragChange(null);
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (didDragRef.current) {
            didDragRef.current = false;
            return;
          }
          onSelectMaster();
          onSelectActiveExtracted(activeExtractedTake.id);
          if (!overlayTrack) {
            void toggleTake(activeExtractedTake.id);
          } else {
            const nextMuted = !overlayTrack.muted;
            updateTrackMixer(overlayTrack.id, { muted: nextMuted });
            if (nextMuted && !originalEnabled) {
              toggleOriginal({ start, end });
            }
            if (isMasterPlaying) {
              const nextLayerIds = [
                ...(originalEnabled || nextMuted ? ['master'] : []),
                ...(!nextMuted ? [overlayTrack.id] : []),
              ];
              dawEngine.updateAuditionLayers(nextLayerIds);
            }
          }
        }}
      >
        {selectorClip && (
          <div className="board-overlay-wave">
            <Clip clip={selectorClip} color={selectorColor} />
          </div>
        )}
        <span className="board-sc-selector-badge">
          #TK{activeExtractedTake.take_number}
        </span>
      </button>
    </div>
  );
};

export interface ClipDragBarProps {
  trackId: string;
  clip: DAWClip;
  liveStart: number;
  totalDuration: number;
  color: string;
  ariaLabel: string;
  inLane?: boolean;
  isDragging: boolean;
  onDragChange: (drag: ClipDragState | null) => void;
}

export const ClipDragBar: React.FC<ClipDragBarProps> = ({
  trackId,
  clip,
  liveStart,
  totalDuration,
  color,
  ariaLabel,
  inLane = false,
  isDragging,
  onDragChange,
}) => {
  const moveClip = useDawStore((s) => s.moveClip);
  const dragRef = useRef<{
    originStart: number;
    startX: number;
    width: number;
    baseDuration: number;
    currentStart: number;
    moved: boolean;
  } | null>(null);

  const safeDur = Math.max(totalDuration, 1);
  const leftPct = Math.max(0, (liveStart / safeDur) * 100);
  const widthPct = Math.max(1.5, Math.min(100 - leftPct, (clip.duration / safeDur) * 100));

  const style: React.CSSProperties = inLane
    ? ({ '--track-color': color } as React.CSSProperties)
    : ({
        '--start-pct': `${leftPct}%`,
        '--width-pct': `${widthPct}%`,
        '--track-color': color,
      } as React.CSSProperties);

  return (
    <div
      role="button"
      tabIndex={0}
      className={`board-clip-drag-bar ${inLane ? 'in-lane ' : ''}${isDragging ? 'is-dragging' : ''}`.trim()}
      aria-label={ariaLabel}
      style={style}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        const laneW =
          e.currentTarget.closest('.board-track-lane')?.getBoundingClientRect().width || 300;
        dragRef.current = {
          originStart: clip.startTime,
          startX: e.clientX,
          width: laneW,
          baseDuration: safeDur,
          currentStart: clip.startTime,
          moved: false,
        };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const st = dragRef.current;
        if (!st) return;
        const dx = e.clientX - st.startX;
        if (!st.moved && Math.abs(dx) < 3) return;
        st.moved = true;
        const nextStart = Math.max(
          0,
          Number((st.originStart + (dx / st.width) * st.baseDuration).toFixed(3)),
        );
        st.currentStart = nextStart;
        onDragChange({ trackId, clipId: clip.id, startTime: nextStart });
      }}
      onPointerUp={(e) => {
        const st = dragRef.current;
        dragRef.current = null;
        onDragChange(null);
        if (st && st.moved) {
          e.stopPropagation();
          moveClip(trackId, clip.id, st.currentStart);
        }
      }}
      onPointerCancel={() => {
        dragRef.current = null;
        onDragChange(null);
      }}
    >
      <GripHorizontal size={10} />
      <span>
        {mmss(liveStart)}–{mmss(liveStart + clip.duration)}
      </span>
    </div>
  );
};

export interface ClipDragBarsProps {
  clips: readonly DAWClip[] | undefined;
  duration: number;
  totalDuration: number;
  clipDrag: ClipDragState | null;
  onClipDragChange: (drag: ClipDragState | null) => void;
}

export const ClipDragBars: React.FC<ClipDragBarsProps> = ({
  clips,
  duration,
  totalDuration,
  clipDrag,
  onClipDragChange,
}) => {
  if (!clips || clips.length === 0) return null;
  const baseDur = duration > 0 ? duration : 60;
  const isSeparated =
    clips.length > 1 ||
    (clips.length === 1 && (clips[0].startTime > 0.02 || clips[0].duration < baseDur - 0.1));
  if (!isSeparated) return null;

  return (
    <>
      {clips.map((clip, idx) => (
        <ClipDragBar
          key={`master-drag-${clip.id}`}
          trackId="master"
          clip={clip}
          liveStart={clip.startTime}
          totalDuration={totalDuration}
          color="#00f0ff"
          ariaLabel={`Drag section ${idx + 1} (${mmss(clip.startTime)} – ${mmss(clip.startTime + clip.duration)})`}
          isDragging={clipDrag?.trackId === 'master' && clipDrag.clipId === clip.id}
          onDragChange={onClipDragChange}
        />
      ))}
    </>
  );
};

export interface MasterHorizonProps {
  audioUrl?: string;
  totalDuration: number;
  segments: MasterSegment[];
  lanes: DAWTrack[];
  selectedTrackId: string;
  highlighted: string[];
  allExtractedTakes: readonly Take[];
  overlays: readonly DAWTrack[];
  drag: ExtractedTakeDrag | null;
  activeExtractedTakeId: string | null;
  onFocusMaster: () => void;
  onFocusDent: (take: Take, overlayTrack: DAWTrack | undefined) => void;
}

export const MasterHorizon: React.FC<MasterHorizonProps> = ({
  audioUrl,
  totalDuration,
  segments,
  lanes,
  selectedTrackId,
  highlighted,
  allExtractedTakes,
  overlays,
  drag,
  activeExtractedTakeId,
  onFocusMaster,
  onFocusDent,
}) => (
  <div
    data-guide="board.master-focus"
    className="board-master-horizon"
    role="button"
    tabIndex={0}
    aria-label="Focus Master track"
    aria-pressed={false}
    onPointerDown={(e) => e.stopPropagation()}
    onClick={(e) => {
      e.stopPropagation();
      onFocusMaster();
    }}
    onKeyDown={(e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        onFocusMaster();
      }
    }}
  >
    <span className="board-master-horizon-tag">MST</span>
    <Master
      audioUrl={audioUrl}
      timelineDuration={totalDuration}
      segments={segments}
      interactive={false}
      showSelection={false}
      lanes={lanes}
      selectedTrackId={selectedTrackId}
      highlighted={highlighted}
      className="board-master-horizon-wave"
    />
    <MasterDents
      variant="horizon"
      allExtractedTakes={allExtractedTakes}
      overlays={overlays}
      totalDuration={totalDuration}
      drag={drag}
      activeExtractedTakeId={activeExtractedTakeId}
      isMasterFocused={false}
      onFocusDent={onFocusDent}
    />
  </div>
);

export interface SegmentHudProps {
  totalDuration: number;
  laneWidth: number;
  laneViewport: Viewport;
  laneKind: 'master' | 'stem';
  onEditSection?: () => void;
}

export const SegmentHud: React.FC<SegmentHudProps> = ({
  totalDuration,
  laneWidth,
  laneViewport,
  laneKind,
  onEditSection,
}) => {
  const selection = useDawStore((s) => s.selection);
  const setSelection = useDawStore((s) => s.setSelection);
  const extractCurrentSection = useDawStore((s) => s.extractCurrentSection);
  const hudRef = useRef<HTMLDivElement | null>(null);
  const { width: segmentHudWidth } = useSize(hudRef);

  if (!selection || selection.end <= selection.start) return null;

  const safeDur = Math.max(totalDuration, 1);
  const hudPad = laneWidth > 0 && laneWidth <= 640 ? 4 : 8;
  const fallbackHudWidth = laneWidth > 0 && laneWidth <= 420 ? 208 : 240;
  const hudPos = computeClampedHudPosition(
    selection.start / safeDur,
    selection.end / safeDur,
    laneWidth,
    segmentHudWidth || fallbackHudWidth,
    hudPad,
    laneViewport,
  );
  if (laneWidth > 0 && !hudPos.visible) return null;

  return (
    <div
      ref={hudRef}
      data-guide="board.selection-actions"
      data-lane={laneKind}
      className="board-segment-hud"
      style={{ left: `${hudPos.leftPx}px` }}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <span className="board-segment-hud-range">
        {mmss(selection.start)} – {mmss(selection.end)}
      </span>
      <Tooltip
        title="Audition Section"
        description="Play only the selected time range once"
        shortcut="Shift+Space"
      >
        <button
          type="button"
          className="board-segment-hud-btn active"
          aria-label="Audition Section"
          onClick={() => {
            const st = useDawStore.getState();
            void dawEngine.audition
              .auditionSelection(selection.start, selection.end, st.selectedTrackId || 'master', false)
              .catch((error) =>
                toast.error(error instanceof Error ? error.message : 'Could not play the section'),
              );
          }}
        >
          <Play size={11} />
          <span className="board-segment-hud-label c1-desktop-only">AUDITION</span>
          <span className="board-segment-hud-label c1-mobile-only">PLAY</span>
        </button>
      </Tooltip>
      <Tooltip title="Extract Section" description="Extract selected section as a new take">
        <button
          type="button"
          className="board-segment-hud-btn"
          aria-label="Extract Section"
          onClick={() => {
            void extractCurrentSection();
          }}
        >
          <Scissors size={11} />
          <span className="board-segment-hud-label">EXTRACT</span>
        </button>
      </Tooltip>
      {onEditSection && (
        <Tooltip
          title="Edit Section"
          description="Focus AI Studio on this selected section"
          shortcut="R"
        >
          <button
            type="button"
            className="board-segment-hud-btn accent"
            aria-label="Edit Section"
            onClick={onEditSection}
          >
            <Sparkles size={11} />
            <span className="board-segment-hud-label">EDIT</span>
          </button>
        </Tooltip>
      )}
      <Tooltip title="Clear Selection" description="Dismiss selected range">
        <button
          type="button"
          className="board-segment-hud-btn clear"
          aria-label="Clear selection"
          onClick={() => setSelection(null)}
        >
          <X size={11} />
        </button>
      </Tooltip>
    </div>
  );
};
