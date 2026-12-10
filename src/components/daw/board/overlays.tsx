import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GripHorizontal,
  Mic2,
  Play,
  Scissors,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { colorAlpha, readPluginPalette, tokenColor } from '@/components/daw/theme';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { computeNeighborHudPosition, type Viewport } from '@/components/wave/geometry';
import { Master } from '@/components/wave/master';
import { useSize } from '@/hooks/use-viewport';
import {
  extractBipolarPeaksFromBuffer,
  extractBipolarPeaksFromUrl,
  readPeaks,
  type BipolarPeaks,
} from '@/lib/audio/peaks';
import { dawEngine } from '@/lib/daw/engine';
import {
  automationValueToNorm,
  getDeviceParamRange,
  volumeToAutomationNorm,
} from '@/lib/daw/host';
import { formatTimecode, snapSeconds } from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';
import { interval, preview, taskLabel, type MasterSegment } from '@/lib/daw/takes';
import {
  VOLUME_BOUNDS,
  isRangeCoveredByIntervals,
  type AutoMode,
  type AutomationLane,
  type CompRange,
  type DAWClip,
  type DAWTrack,
  type DeviceKind,
  type Take,
  type TakeLane,
} from '@/lib/daw/types';
import { mmss } from '@/lib/format';
import { getPhaseLockedGroupIds } from '../clip/stage';

export interface ExtractedTakeDrag {
  id: string;
  shift: number;
}

export interface ClipDragState {
  trackId: string;
  clipId: string;
  startTime: number;
}

export interface NeighborLayout {
  stackHeight: number;
  laneTop: number;
  laneBottom: number;
}

export interface ExtractedTakeInterval {
  start: number;
  end: number;
  overlayTrack: DAWTrack | undefined;
  clip: DAWClip | undefined;
}

export type AutoPassMode = 'trim' | 'preview' | null;

export function getTrackAutoPassMode(trackId: string): AutoPassMode {
  return useDawStore.getState().autoPassByTrack[trackId] ?? null;
}

export function setTrackAutoPassMode(trackId: string, mode: AutoPassMode): void {
  useDawStore.getState().setTrackAutoPassMode(trackId, mode);
}

export function useTrackAutoPassMode(trackId: string): AutoPassMode {
  return useDawStore((s) => s.autoPassByTrack[trackId] ?? null);
}

export function linearToLogSlider(linear: number): number {
  if (!(linear > 0.0005)) return 0;
  const db = 20 * Math.log10(linear);
  if (db <= -60) return 0;
  if (db >= 6) return 1;
  if (db >= 0) return 0.75 + (db / 6) * 0.25;
  return 0.75 * Math.pow((db + 60) / 60, 1.35);
}

export function logSliderToLinear(pos: number): number {
  const clamped = Math.max(0, Math.min(1, pos));
  if (clamped <= 0.002) return 0;
  const db =
    clamped >= 0.75
      ? ((clamped - 0.75) / 0.25) * 6
      : -60 + 60 * Math.pow(clamped / 0.75, 1 / 1.35);
  return Math.max(0, Math.min(VOLUME_BOUNDS.max, Math.pow(10, db / 20)));
}

export function readTrackParamNorm(track: DAWTrack, targetParam: string): number {
  if (targetParam === 'volume') {
    return volumeToAutomationNorm(track.mixer?.volume ?? track.volume ?? 1);
  }
  if (targetParam === 'pan') {
    return automationValueToNorm('pan', track.mixer?.pan ?? track.pan ?? 0);
  }
  if (targetParam === 'width') {
    return automationValueToNorm('width', track.bus?.width ?? 1);
  }
  if (targetParam === 'trimDb') {
    return automationValueToNorm('trimDb', track.bus?.trimDb ?? 0);
  }
  if (targetParam === 'hpfHz') {
    return automationValueToNorm('hpfHz', track.bus?.hpfHz ?? 0);
  }
  if (targetParam === 'sendA') {
    return automationValueToNorm('sendA', track.bus?.sendA ?? 0);
  }
  if (targetParam === 'sendB') {
    return automationValueToNorm('sendB', track.bus?.sendB ?? 0);
  }
  if (targetParam.startsWith('spatial:')) {
    const key = targetParam.slice('spatial:'.length);
    const sp = track.spatial;
    const raw =
      key === 'azimuth'
        ? (sp?.azimuth ?? 0)
        : key === 'elevation'
          ? (sp?.elevation ?? 0)
          : key === 'distance'
            ? (sp?.distance ?? 1)
            : key === 'roomSize'
              ? (sp?.roomSize ?? 0.35)
              : (sp?.spread ?? 0.5);
    const range = getDeviceParamRange('spatial', key);
    if (range && range.max > range.min) {
      return Math.max(0, Math.min(1, (raw - range.min) / (range.max - range.min)));
    }
    return 0.5;
  }
  if (targetParam.startsWith('device:')) {
    const parts = targetParam.split(':');
    const devId = parts[1] ?? '';
    const paramKey = parts.slice(2).join(':');
    const dev = track.devices?.find((d) => d.id === devId);
    const rawVal = dev?.params?.[paramKey];
    if (dev && typeof rawVal === 'number' && Number.isFinite(rawVal)) {
      const range = getDeviceParamRange(dev.kind, paramKey);
      if (range && range.max > range.min) {
        return Math.max(0, Math.min(1, (rawVal - range.min) / (range.max - range.min)));
      }
      return Math.max(0, Math.min(1, rawVal));
    }
  }
  return volumeToAutomationNorm(track.mixer?.volume ?? track.volume ?? 1);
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
  const shift = drag?.id === take.id ? drag.shift : 0;
  const start = Math.max(0, range.start + shift);
  const end = start + Math.max(0.5, range.end - range.start);
  return { start, end, overlayTrack: undefined, clip: undefined };
}

export function clearNonMasterSolos(): void {
  const { tracks, updateTrackMixer } = useDawStore.getState();
  tracks.forEach((t) => {
    if (t.id !== 'master' && t.solo) {
      updateTrackMixer(t.id, { solo: false });
    }
  });
}

const SELECTOR_WAVE_BINS = 256;

const SelectorMiniWave: React.FC<{ clip: DAWClip; color: string }> = ({ clip, color }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const { width: cssW, height: cssH } = useSize(containerRef);
  const [peaks, setPeaks] = useState<BipolarPeaks | null>(() =>
    clip.url ? readPeaks(clip.url, SELECTOR_WAVE_BINS, clip.offset, clip.duration) : null,
  );

  useEffect(() => {
    let active = true;
    setPeaks(clip.url ? readPeaks(clip.url, SELECTOR_WAVE_BINS, clip.offset, clip.duration) : null);
    if (!clip.url) return;
    void extractBipolarPeaksFromUrl(clip.url, SELECTOR_WAVE_BINS, clip.offset, clip.duration, 'low')
      .then((res) => {
        if (active && res) setPeaks(res);
      })
      .catch((err) => {
        console.warn('[board/overlays] selector mini-wave peak load failed', err);
      });
    return () => {
      active = false;
    };
  }, [clip.url, clip.offset, clip.duration]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || cssW <= 0 || cssH <= 0) return;
    const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
    const w = Math.floor(cssW);
    const h = Math.floor(cssH);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!peaks || peaks.bins === 0) return;
    const palette = readPluginPalette();
    drawMiniWaveEnvelope(ctx, peaks, 0, w, h, 0, 1, color, colorAlpha(palette.ink, 0.72), 0.9);
  }, [peaks, cssW, cssH, color]);

  return (
    <div ref={containerRef} className="c1-comp-wave-wrap" aria-hidden="true">
      <canvas ref={canvasRef} className="c1-comp-wave-canvas" data-peaks={peaks?.bins ?? 0} />
    </div>
  );
};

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
  const containerRef = useRef<HTMLDivElement | null>(null);
  const { width: measuredWidth } = useSize(containerRef);

  if (allExtractedTakes.length === 0) return null;
  const safeDur = Math.max(totalDuration, 1);
  const laneWidth =
    measuredWidth > 0
      ? measuredWidth
      : typeof window !== 'undefined'
        ? Math.max(120, window.innerWidth - 104)
        : 600;
  const minClusterPct = Math.max(3.4, (42 / Math.max(120, laneWidth)) * 100);

  const sortedDents = allExtractedTakes
    .map((take) => {
      const { start, end, overlayTrack } = getExtractedTakeInterval(
        take,
        overlays,
        totalDuration,
        drag,
      );
      const leftPct = Math.max(0.5, Math.min(98.5, (start / safeDur) * 100));
      const widthPct = Math.max(0.8, Math.min(100 - leftPct, ((end - start) / safeDur) * 100));
      return { take, start, end, overlayTrack, leftPct, widthPct };
    })
    .sort((a, b) => a.leftPct - b.leftPct || a.take.take_number - b.take.take_number);

  // Cluster co-located pins based on actual lane pixel width into non-overlapping cycleable pills (#13+2)
  type DentItem = (typeof sortedDents)[number];
  const clusters: Array<{ anchor: DentItem; items: DentItem[] }> = [];
  for (const item of sortedDents) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(item.leftPct - last.anchor.leftPct) < minClusterPct) {
      last.items.push(item);
    } else {
      clusters.push({ anchor: item, items: [item] });
    }
  }

  return (
    <div
      ref={containerRef}
      className={`board-sc-dents is-${variant}`}
      aria-label="Extracted take markers"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {clusters.map((cluster, orderIdx) => {
        const selectedIdx = cluster.items.findIndex((it) => it.take.id === activeExtractedTakeId);
        const primary = selectedIdx >= 0 ? cluster.items[selectedIdx] : cluster.anchor;
        const { take, start, end, overlayTrack, widthPct } = primary;
        const pinLeftPct = cluster.anchor.leftPct;
        const isTakeColored = cluster.items.some((it) => Boolean(it.overlayTrack && !it.overlayTrack.muted));
        const isSelectedDent = selectedIdx >= 0 && isMasterFocused;
        const isRightEdge = pinLeftPct > 91;
        const extraCount = cluster.items.length - 1;
        const dentColor =
          overlayTrack?.color || (isTakeColored ? 'var(--primary)' : 'var(--accent)');
        const badgeText =
          extraCount > 0 ? `#${take.take_number}+${extraCount}` : `#${take.take_number}`;
        return (
          <Tooltip
            key={`dent-${variant}-${cluster.anchor.take.id}`}
            title={
              extraCount > 0
                ? `${cluster.items.length} Takes (${cluster.items.map((i) => `#${i.take.take_number}`).join(', ')})`
                : `${taskLabel(take.task)} #${take.take_number}`
            }
            description={
              extraCount > 0
                ? `[${mmss(start)} ➔ ${mmss(end)}] • Click to cycle takes at this position`
                : `[${mmss(start)} ➔ ${mmss(end)}] • Click to select on Master`
            }
          >
            <button
              type="button"
              className={`board-sc-dent ${isTakeColored ? 'is-colored' : 'is-uncolored'} ${isSelectedDent ? 'is-selected' : ''} ${isRightEdge ? 'is-right-edge' : ''}`}
              style={
                {
                  '--dent-left': `${pinLeftPct}%`,
                  '--dent-width': `${widthPct}%`,
                  '--dent-color': dentColor,
                  '--dent-stack-idx': 0,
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
                const nextItem =
                  selectedIdx >= 0 && cluster.items.length > 1
                    ? cluster.items[(selectedIdx + 1) % cluster.items.length]
                    : primary;
                onFocusDent(nextItem.take, nextItem.overlayTrack);
              }}
            >
              <span className="board-sc-dent-head">{badgeText}</span>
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
        toast.error(sanitizeUiError(error, 'Could not play the section')),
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
            {isPlayingTarget ? <Square size={12} /> : <Play size={12} />}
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
                    isHud && !isCurrentChoice && (overlappingTakes.length > 2 || allExtractedTakes.length > 2)
                      ? 'board-sc-choice-extra'
                      : ''
                  }`.trim()}
                  aria-label={`Take #${choiceTake.take_number} audio`}
                  aria-pressed={isChoiceActive}
                  onClick={(e) => void handleToggleTakeChoice(choiceTake, choiceOverlay, e)}
                >
                  <span className="board-tk-prefix">TK</span>#{choiceTake.take_number}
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

          {isHud && (overlappingTakes.length > 2 || allExtractedTakes.length > 2) && (
            <>
              <Tooltip
                title="Extracted Takes"
                description={`Choose from ${allExtractedTakes.length} extracted takes`}
              >
                <button
                  ref={takesSheetBtnRef}
                  type="button"
                  className="board-sc-choice-btn board-sc-takes-sheet-trigger"
                  aria-label={`Switch extracted take (${allExtractedTakes.length} takes)`}
                  aria-expanded={isTakesSheetOpen}
                  aria-haspopup="menu"
                  onClick={() => setIsTakesSheetOpen((prev) => !prev)}
                >
                  <span className="board-takes-lbl-full">TAKES ({allExtractedTakes.length})</span>
                  <span className="board-takes-lbl-short">{allExtractedTakes.length}</span>
                  <ChevronDown size={11} />
                </button>
              </Tooltip>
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
          <Check size={isHud ? 12 : 10} />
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
          <Trash2 size={isHud ? 12 : 10} />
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
            <X size={12} />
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
  neighborLayout?: NeighborLayout;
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
  neighborLayout?: NeighborLayout;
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
  neighborLayout,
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
  const { width: selectorHudWidth, height: selectorHudHeight } = useSize(hudRef);

  const hudPad = laneWidth > 0 && laneWidth <= 640 ? 4 : 8;
  const fallbackHudWidth = laneWidth > 0 && laneWidth <= 480 ? 188 : 240;
  const hudPos = computeNeighborHudPosition({
    startRatio,
    endRatio,
    waveWidth: laneWidth,
    stackHeight: neighborLayout?.stackHeight ?? 0,
    laneTop: neighborLayout?.laneTop ?? 0,
    laneBottom: neighborLayout?.laneBottom ?? 0,
    hudWidth: selectorHudWidth || fallbackHudWidth,
    hudHeight: selectorHudHeight || 30,
    gap: 4,
    pad: hudPad,
    viewport: laneViewport,
  });
  if (laneWidth > 0 && !hudPos.visible) return null;

  return (
    <div
      ref={hudRef}
      className="board-sc-selector-hud"
      data-multi-takes={allExtractedTakes.length > 2 ? 'true' : undefined}
      data-placement={hudPos.placement}
      style={
        {
          left: `${hudPos.leftPx}px`,
          top: `${hudPos.topPx}px`,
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
  neighborLayout,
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
    wasUnmounted: boolean;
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
  const selectorColor =
    overlayTrack?.color || tokenColor(isTakeColored ? '--primary' : '--accent');

  if (part === 'hud') {
    return (
      <ExtractedSelectorHud
        take={activeExtractedTake}
        allExtractedTakes={allExtractedTakes}
        overlays={overlays}
        totalDuration={totalDuration}
        laneWidth={laneWidth}
        laneViewport={laneViewport}
        neighborLayout={neighborLayout}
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
          if (event.button !== 0 || pendingTake) return;
          event.stopPropagation();
          didDragRef.current = false;
          const width =
            event.currentTarget
              .closest('.c1-lane-wave-area, .board-track-lane')
              ?.getBoundingClientRect().width ||
            laneWidth ||
            300;
          const origins =
            overlayTrack && overlayTrack.clips.length > 0
              ? overlayTrack.clips.map((partClip) => partClip.origin ?? partClip.startTime)
              : [start];
          const curShift = clip ? clip.startTime - (clip.origin ?? clip.startTime) : 0;
          draggingRef.current = {
            id: activeExtractedTake.id,
            x: event.clientX,
            shift: curShift,
            width,
            baseDuration: totalDuration,
            minimum: -Math.min(...origins),
            maximum: Math.max(totalDuration, 300),
            current: curShift,
            wasUnmounted: !overlayTrack,
          };
          if (typeof event.currentTarget.setPointerCapture === 'function') {
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch (err) {
              console.warn('[board/overlays] take region pointer capture skipped', err);
            }
          }
        }}
        onPointerMove={(event) => {
          const state = draggingRef.current;
          if (
            !state ||
            state.id !== activeExtractedTake.id ||
            (Math.abs(event.clientX - state.x) < 3 && !didDragRef.current)
          ) {
            return;
          }
          didDragRef.current = true;
          const zoom = Math.max(1, laneViewport.zoomFactor || 1);
          state.current = Math.max(
            state.minimum,
            Math.min(
              state.maximum,
              state.shift + ((event.clientX - state.x) / state.width / zoom) * state.baseDuration,
            ),
          );
          onDragChange({ id: state.id, shift: state.current });
        }}
        onPointerUp={(event) => {
          const state = draggingRef.current;
          draggingRef.current = null;
          onDragChange(null);
          if (typeof event.currentTarget.hasPointerCapture === 'function') {
            try {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
            } catch (err) {
              console.warn('[board/overlays] take region pointer release skipped', err);
            }
          }
          if (didDragRef.current && state) {
            event.stopPropagation();
            const targetId = state.id;
            const targetShift = state.current;
            if (state.wasUnmounted) {
              void toggleTake(targetId).then(() => moveTake(targetId, targetShift));
            } else {
              void moveTake(targetId, targetShift);
            }
            onSelectMaster();
          }
        }}
        onPointerCancel={(event) => {
          draggingRef.current = null;
          onDragChange(null);
          if (typeof event.currentTarget.hasPointerCapture === 'function') {
            try {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
            } catch (err) {
              console.warn('[board/overlays] take region cancel release skipped', err);
            }
          }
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
            <SelectorMiniWave clip={selectorClip} color={selectorColor} />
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
  zoomFactor?: number;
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
  zoomFactor = 1,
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
          e.currentTarget
            .closest('.c1-lane-wave-area, .board-track-lane')
            ?.getBoundingClientRect().width || 300;
        dragRef.current = {
          originStart: clip.startTime,
          startX: e.clientX,
          width: laneW,
          baseDuration: safeDur,
          currentStart: clip.startTime,
          moved: false,
        };
        if (typeof e.currentTarget.setPointerCapture === 'function') {
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch (err) {
            console.warn('[board/overlays] clip drag bar pointer capture skipped', err);
          }
        }
      }}
      onPointerMove={(e) => {
        const st = dragRef.current;
        if (!st) return;
        const dx = e.clientX - st.startX;
        if (!st.moved && Math.abs(dx) < 3) return;
        st.moved = true;
        const zoom = Math.max(1, zoomFactor || 1);
        const nextStart = Math.max(
          0,
          Number((st.originStart + (dx / st.width / zoom) * st.baseDuration).toFixed(3)),
        );
        st.currentStart = nextStart;
        onDragChange({ trackId, clipId: clip.id, startTime: nextStart });
      }}
      onPointerUp={(e) => {
        const st = dragRef.current;
        dragRef.current = null;
        onDragChange(null);
        if (typeof e.currentTarget.hasPointerCapture === 'function') {
          try {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          } catch (err) {
            console.warn('[board/overlays] clip drag bar pointer release skipped', err);
          }
        }
        if (st && st.moved) {
          e.stopPropagation();
          const deltaSec = st.currentStart - st.originStart;
          moveClip(trackId, clip.id, st.currentStart);
          const lockedIds = getPhaseLockedGroupIds();
          if (lockedIds.includes(trackId) && Math.abs(deltaSec) > 0.0005) {
            const allTracks = useDawStore.getState().tracks;
            for (const peerId of lockedIds) {
              if (peerId === trackId) continue;
              const peer = allTracks.find((t) => t.id === peerId);
              if (!peer) continue;
              for (const peerClip of peer.clips) {
                const shifted = Math.max(0, Number((peerClip.startTime + deltaSec).toFixed(3)));
                moveClip(peerId, peerClip.id, shifted);
              }
            }
          }
        }
      }}
      onPointerCancel={(e) => {
        dragRef.current = null;
        onDragChange(null);
        if (typeof e.currentTarget.hasPointerCapture === 'function') {
          try {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          } catch (err) {
            console.warn('[board/overlays] clip drag bar cancel release skipped', err);
          }
        }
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
  zoomFactor?: number;
  clipDrag: ClipDragState | null;
  onClipDragChange: (drag: ClipDragState | null) => void;
}

export const ClipDragBars: React.FC<ClipDragBarsProps> = ({
  clips,
  duration,
  totalDuration,
  zoomFactor = 1,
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
          zoomFactor={zoomFactor}
          color="var(--accent)"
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
  neighborLayout?: NeighborLayout;
  laneKind: 'master' | 'stem';
  isSpectral?: boolean;
  onEditSection?: () => void;
  onCaptureVoice?: () => void;
}

export const SegmentHud: React.FC<SegmentHudProps> = ({
  totalDuration,
  laneWidth,
  laneViewport,
  neighborLayout,
  laneKind,
  isSpectral = false,
  onEditSection,
  onCaptureVoice,
}) => {
  const selection = useDawStore((s) => s.selection);
  const setSelection = useDawStore((s) => s.setSelection);
  const extractCurrentSection = useDawStore((s) => s.extractCurrentSection);
  const hudRef = useRef<HTMLDivElement | null>(null);
  const { width: segmentHudWidth, height: segmentHudHeight } = useSize(hudRef);

  if (!selection || selection.end <= selection.start) return null;

  const safeDur = Math.max(totalDuration, 1);
  const hudPad = laneWidth > 0 && laneWidth <= 640 ? 4 : 8;
  const fallbackHudWidth = laneWidth > 0 && laneWidth <= 480 ? 156 : 240;
  const effectiveHudWidth = segmentHudWidth || fallbackHudWidth;
  const hudPos = computeNeighborHudPosition({
    startRatio: selection.start / safeDur,
    endRatio: selection.end / safeDur,
    waveWidth: laneWidth,
    stackHeight: neighborLayout?.stackHeight ?? 0,
    laneTop: neighborLayout?.laneTop ?? 0,
    laneBottom: neighborLayout?.laneBottom ?? 0,
    hudWidth: effectiveHudWidth,
    hudHeight: segmentHudHeight || 30,
    gap: 4,
    pad: hudPad,
    viewport: laneViewport,
  });
  if (laneWidth > 0 && !hudPos.visible) return null;

  const spectralLeftGutter = isSpectral ? 34 : hudPad;
  const clampedLeftPx =
    isSpectral && laneWidth > 0
      ? Math.max(
          spectralLeftGutter,
          Math.min(Math.max(spectralLeftGutter, laneWidth - effectiveHudWidth - 4), hudPos.leftPx),
        )
      : hudPos.leftPx;

  return (
    <div
      ref={hudRef}
      data-guide="board.selection-actions"
      data-lane={laneKind}
      data-placement={hudPos.placement}
      className="board-segment-hud"
      style={{ left: `${clampedLeftPx}px`, top: `${hudPos.topPx}px` }}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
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
                toast.error(sanitizeUiError(error, 'Could not play the section')),
              );
          }}
        >
          <Play size={12} />
          <span className="board-segment-hud-label">AUDITION</span>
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
          <Scissors size={12} />
          <span className="board-segment-hud-label">EXTRACT</span>
        </button>
      </Tooltip>
      {onCaptureVoice && (
        <Tooltip
          title="Save Voice"
          description="Save this vocal to your library"
        >
          <button
            type="button"
            className="board-segment-hud-btn"
            aria-label="Save Voice"
            onClick={onCaptureVoice}
          >
            <Mic2 size={12} />
            <span className="board-segment-hud-label">VOICE</span>
          </button>
        </Tooltip>
      )}
      {onEditSection && (
        <Tooltip
          title="Edit Section"
          description="Focus AI Studio on this selected section"
          shortcut="Shift+R"
        >
          <button
            type="button"
            className="board-segment-hud-btn accent"
            aria-label="Edit Section"
            onClick={onEditSection}
          >
            <Sparkles size={12} />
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
          <X size={12} />
        </button>
      </Tooltip>
    </div>
  );
};

/* ============================================================================
   BOARD AUTOMATION OVERLAY CONTROLS (Modes R/T/L/W/TR/PR, Paged Target Picker & Trim Drag)
   ============================================================================ */

export interface AutomationTargetOption {
  param: string;
  label: string;
  shortLabel: string;
  deviceId?: string;
  paramKey?: string;
  autoMountKind?: DeviceKind;
  isDb?: boolean;
}

const AUTO_MODES: ReadonlyArray<{ id: AutoMode; short: string; label: string; desc: string }> = [
  { id: 'read', short: 'R', label: 'READ', desc: 'Follow recorded automation curve' },
  { id: 'touch', short: 'T', label: 'TOUCH', desc: 'Record while touching fader, then return to curve' },
  { id: 'latch', short: 'L', label: 'LATCH', desc: 'Hold last written value after releasing fader' },
  { id: 'write', short: 'W', label: 'WRITE', desc: 'Overwrite curve continuously during playback' },
];

const AUTO_PASS_MODES: ReadonlyArray<{
  id: 'trim' | 'preview';
  short: string;
  label: string;
  pillTone: string;
  desc: string;
}> = [
  {
    id: 'trim',
    short: 'TR',
    label: 'TRIM',
    pillTone: 'is-touch',
    desc: 'Apply relative fader offsets across the automation curve',
  },
  {
    id: 'preview',
    short: 'PR',
    label: 'PREVIEW',
    pillTone: 'is-latch',
    desc: 'Audition live changes without writing until Capture',
  },
];

const AUTO_TARGETS_PER_PAGE = 6;

function formatParamDisplay(key: string): string {
  const words: string[] = [];
  let current = '';
  for (let i = 0; i < key.length; i++) {
    const ch = key[i];
    if (ch === '_' || ch === '-' || ch === ' ') {
      if (current) {
        words.push(current);
        current = '';
      }
      continue;
    }
    const prev = i > 0 ? key[i - 1] : '';
    const isUpper = ch >= 'A' && ch <= 'Z';
    const prevLower = prev >= 'a' && prev <= 'z';
    if (isUpper && prevLower && current) {
      words.push(current);
      current = ch;
    } else {
      current += ch;
    }
  }
  if (current) words.push(current);
  return words
    .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

export function buildTrackAutomationTargets(track: DAWTrack | undefined): AutomationTargetOption[] {
  const base: AutomationTargetOption[] = [
    { param: 'volume', label: 'Volume', shortLabel: 'VOL', isDb: true },
    { param: 'pan', label: 'Pan', shortLabel: 'PAN' },
    { param: 'width', label: 'Stereo Width', shortLabel: 'WIDTH' },
    { param: 'trimDb', label: 'Input Trim', shortLabel: 'TRIM', isDb: true },
    { param: 'hpfHz', label: 'High-Pass Filter', shortLabel: 'HPF' },
    { param: 'sendA', label: 'Send A', shortLabel: 'SND A' },
    { param: 'sendB', label: 'Send B', shortLabel: 'SND B' },
  ];

  const devices = track?.devices ?? [];
  const hasSpatialDevice = devices.some(
    (d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.space',
  );
  const hasExciterDevice = devices.some((d) => d.kind === 'exciter');

  if (!hasSpatialDevice) {
    base.push(
      { param: 'spatial:azimuth', label: '3D Spatial · Azimuth', shortLabel: '3D:AZI', paramKey: 'azimuth' },
      { param: 'spatial:elevation', label: '3D Spatial · Elevation', shortLabel: '3D:ELV', paramKey: 'elevation' },
      { param: 'spatial:distance', label: '3D Spatial · Distance', shortLabel: '3D:DST', paramKey: 'distance' },
      { param: 'spatial:spread', label: '3D Spatial · Spread', shortLabel: '3D:SPR', paramKey: 'spread' },
    );
  }

  for (const dev of devices) {
    const devShort = dev.name.split(' ').join('').slice(0, 4).toUpperCase();
    for (const [key, val] of Object.entries(dev.params ?? {})) {
      if (typeof val !== 'number' || !Number.isFinite(val)) continue;
      const keyShort = key.slice(0, 5).toUpperCase();
      base.push({
        param: `device:${dev.id}:${key}`,
        label: `${dev.name} · ${formatParamDisplay(key)}`,
        shortLabel: `${devShort}:${keyShort}`,
        deviceId: dev.id,
        paramKey: key,
      });
    }
  }

  if (!hasExciterDevice) {
    base.push(
      {
        param: 'exciter:drive',
        label: 'Harmonic Exciter · Drive',
        shortLabel: 'EXC:DRIV',
        paramKey: 'drive',
        autoMountKind: 'exciter',
      },
      {
        param: 'exciter:airMix',
        label: 'Harmonic Exciter · Air Mix',
        shortLabel: 'EXC:AIR',
        paramKey: 'airMix',
        autoMountKind: 'exciter',
      },
      {
        param: 'exciter:cutoffHz',
        label: 'Harmonic Exciter · Cutoff Hz',
        shortLabel: 'EXC:FREQ',
        paramKey: 'cutoffHz',
        autoMountKind: 'exciter',
      },
      {
        param: 'exciter:sibilanceGuard',
        label: 'Harmonic Exciter · Sibilance Guard',
        shortLabel: 'EXC:SIB',
        paramKey: 'sibilanceGuard',
        autoMountKind: 'exciter',
      },
    );
  }

  return base;
}

export interface AutomationControlsProps {
  trackId: string;
  track: DAWTrack | undefined;
  lane: AutomationLane | null;
  activeParam: string;
  onSelectTarget: (target: AutomationTargetOption) => void;
  trailingAction?: React.ReactNode;
}

export const AutomationControls: React.FC<AutomationControlsProps> = ({
  trackId,
  track,
  lane,
  activeParam,
  onSelectTarget,
  trailingAction,
}) => {
  const setTrackAutoMode = useDawStore((s) => s.setTrackAutoMode);
  const trimAutomationLane = useDawStore((s) => s.trimAutomationLane);
  const passMode = useTrackAutoPassMode(trackId);
  const [isTargetOpen, setIsTargetOpen] = useState(false);
  const [targetPage, setTargetPage] = useState(0);
  const targetBtnRef = useRef<HTMLButtonElement | null>(null);

  const targets = useMemo(() => buildTrackAutomationTargets(track), [track]);
  const activeTarget = targets.find((t) => t.param === activeParam) ?? targets[0];
  const currentMode: AutoMode = track?.autoMode ?? lane?.mode ?? 'read';
  const totalTargetPages = Math.max(1, Math.ceil(targets.length / AUTO_TARGETS_PER_PAGE));
  const safeTargetPage = Math.min(targetPage, totalTargetPages - 1);
  const visibleTargets = targets.slice(
    safeTargetPage * AUTO_TARGETS_PER_PAGE,
    (safeTargetPage + 1) * AUTO_TARGETS_PER_PAGE,
  );

  const trimDb = Number.isFinite(lane?.trimDb)
    ? Number(lane!.trimDb)
    : Number(((lane?.trimOffset ?? 0) * 24).toFixed(1));

  const trimLabel = activeTarget.isDb
    ? `${trimDb >= 0 ? '+' : ''}${trimDb.toFixed(1)}dB`
    : `${trimDb >= 0 ? '+' : ''}${Math.round((trimDb / 24) * 100)}%`;

  const startTrimDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const startY = e.clientY;
    const originDb = trimDb;

    const onMove = (ev: PointerEvent) => {
      const dy = startY - ev.clientY;
      const nextDb = Math.max(-24, Math.min(24, Number((originDb + dy * 0.25).toFixed(1))));
      trimAutomationLane(trackId, activeTarget.param, nextDb);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  return (
    <div className="c1-auto-controls" onClick={(e) => e.stopPropagation()}>
      <div className="c1-auto-row-top">
        <Tooltip
          title={`Automation Target: ${activeTarget.label}`}
          description="Pick Volume, Pan, Width, Input Trim, HPF, Sends, 3D Spatial, Exciter, or any device parameter"
        >
          <button
            ref={targetBtnRef}
            type="button"
            className="c1-btn c1-btn-xs c1-btn-amber c1-auto-target-btn"
            aria-haspopup="menu"
            aria-expanded={isTargetOpen}
            aria-label={`Automation target ${activeTarget.label}`}
            onClick={() => {
              setIsTargetOpen((prev) => {
                const nextOpen = !prev;
                if (nextOpen) {
                  const idx = targets.findIndex((t) => t.param === activeTarget.param);
                  if (idx >= 0) setTargetPage(Math.floor(idx / AUTO_TARGETS_PER_PAGE));
                }
                return nextOpen;
              });
            }}
          >
            <span className="c1-auto-target-lbl">{activeTarget.shortLabel}</span>
            <ChevronDown size={9} />
          </button>
        </Tooltip>

        <Popover
          open={isTargetOpen}
          onClose={() => setIsTargetOpen(false)}
          anchorRef={targetBtnRef}
          placement="bottom"
          align="start"
          className="c1-hdr-menu c1-auto-target-menu"
          role="menu"
          ariaLabel="Automation target parameter"
        >
          {visibleTargets.map((opt) => (
            <button
              key={opt.param}
              type="button"
              role="menuitemradio"
              aria-checked={opt.param === activeTarget.param}
              className={`c1-hdr-menu-item ${opt.param === activeTarget.param ? 'active' : ''}`}
              onClick={() => {
                onSelectTarget(opt);
                setIsTargetOpen(false);
              }}
            >
              <span>{opt.label}</span>
            </button>
          ))}
          {totalTargetPages > 1 && (
            <div className="c1-auto-target-pager">
              <button
                type="button"
                className="c1-btn c1-btn-xs"
                disabled={safeTargetPage <= 0}
                aria-label="Previous automation targets"
                onClick={(e) => {
                  e.stopPropagation();
                  setTargetPage((p) => Math.max(0, p - 1));
                }}
              >
                <ChevronLeft size={10} />
              </button>
              <span>
                {safeTargetPage + 1}/{totalTargetPages}
              </span>
              <button
                type="button"
                className="c1-btn c1-btn-xs"
                disabled={safeTargetPage >= totalTargetPages - 1}
                aria-label="Next automation targets"
                onClick={(e) => {
                  e.stopPropagation();
                  setTargetPage((p) => Math.min(totalTargetPages - 1, p + 1));
                }}
              >
                <ChevronRight size={10} />
              </button>
            </div>
          )}
        </Popover>

        <Tooltip
          title={`Automation Trim (${trimLabel})`}
          description="Drag up or down to offset the entire curve · Double-click to reset"
        >
          <button
            type="button"
            className={`c1-btn c1-btn-xs c1-auto-trim-btn ${Math.abs(trimDb) >= 0.1 ? 'c1-btn-cyan' : ''}`}
            aria-label={`Trim automation lane (${trimLabel})`}
            onPointerDown={startTrimDrag}
            onDoubleClick={(e) => {
              e.stopPropagation();
              trimAutomationLane(trackId, activeTarget.param, 0);
            }}
          >
            <span>TRIM {trimLabel}</span>
          </button>
        </Tooltip>
      </div>

      <div className="c1-auto-row-bot">
        <div
          className="c1-auto-mode-pills"
          role="group"
          aria-label="Automation mode"
          style={{ gridTemplateColumns: 'repeat(6, minmax(0, 1fr))' }}
        >
          {AUTO_MODES.map((m) => {
            const active = currentMode === m.id && passMode === null;
            return (
              <Tooltip key={m.id} title={`Automation ${m.label}`} description={m.desc}>
                <button
                  type="button"
                  className={`c1-auto-pill is-${m.id} ${active ? 'active' : ''}`}
                  title={`${m.label} — ${m.desc}`}
                  aria-pressed={active}
                  aria-label={`Automation ${m.label} mode`}
                  onClick={() => {
                    setTrackAutoPassMode(trackId, null);
                    setTrackAutoMode(trackId, m.id);
                  }}
                >
                  <span>{m.short}</span>
                </button>
              </Tooltip>
            );
          })}
          {AUTO_PASS_MODES.map((pm) => {
            const active = passMode === pm.id;
            return (
              <Tooltip key={pm.id} title={`Automation ${pm.label}`} description={pm.desc}>
                <button
                  type="button"
                  className={`c1-auto-pill ${pm.pillTone} ${active ? 'active' : ''}`}
                  title={`${pm.label} — ${pm.desc}`}
                  aria-pressed={active}
                  aria-label={`Automation ${pm.label} mode`}
                  onClick={() => setTrackAutoPassMode(trackId, active ? null : pm.id)}
                >
                  <span>{pm.short}</span>
                </button>
              </Tooltip>
            );
          })}
        </div>
        {trailingAction}
      </div>
    </div>
  );
};
