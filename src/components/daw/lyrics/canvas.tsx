import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Maximize2, Pencil, SlidersHorizontal, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { UnpaidError } from '@/lib/api/stream';
import { Languages } from '@/components/songs/languages';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { IdentityContext } from '@/contexts/identity';
import { useMobile, useSize } from '@/hooks/use-viewport';
import {
  mapPlayheadTimeToSourceTime,
  mapSourceTimeToPlayheadTime,
} from '@/lib/audio/sculpt';
import { dawEngine } from '@/lib/daw/engine';
import { extractWordSpans, resolveVocalTrack, selectWordForRepaint, type WordSpan } from '@/lib/daw/lyrics';
import { useDawStore } from '@/lib/daw/store';
import type { Device, DeviceKind } from '@/lib/daw/types';
import {
  applyWordTargetedAutomation,
  listAutomatableDeviceParams,
  resolveWordTargetParam,
} from '@/lib/daw/window';
import { bindWheel } from '@/lib/dom/wheel';
import { clock } from '@/lib/format';
import { openGate } from '@/lib/gate';
import { alignEditorLyrics } from '@/lib/lyrics/api';
import { isBracketOnlyLine } from '@/lib/lyrics/blocks';
import { getTagDescription } from '@/lib/lyrics/tags';
import { useStore } from '@/lib/store';
import {
  buildDisplayAlignment,
  computeTagRanges,
  isLyricsAlignmentDirty,
  resolveEffectiveLyricsSculpt,
} from './align';
import { Highlight, type LyricsPagerMeta } from './highlight';

const PRIMARY_STRUCTURE_TAGS = ['[Verse]', '[Chorus]', '[Bridge]', '[Outro]'] as const;
const WORD_FX_QUICK_STOCK: ReadonlyArray<{ kind: DeviceKind; label: string }> = [
  { kind: 'reverb', label: 'Reverb' },
  { kind: 'delay', label: 'Delay' },
  { kind: 'filter', label: 'Filter' },
  { kind: 'saturator', label: 'Drive' },
];
const WORD_FX_RAMP_MS = [15, 30, 60] as const;
const WORD_FX_DEVICES_PER_PAGE = 6;
const EDIT_WHEEL_STEP_PX = 48;
const EDIT_WHEEL_COOLDOWN_MS = 160;
const EDIT_WHEEL_IDLE_RESET_MS = 260;

interface EditPage {
  startLine: number;
  endLine: number;
  label: string;
}

function formatSectionLabel(raw: string): string {
  let s = raw.trim();
  if (s.startsWith('[')) s = s.slice(1);
  if (s.endsWith(']')) s = s.slice(0, -1);
  s = s.trim();
  if (!s) return 'Section';
  return s
    .split(' ')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function visualRowsForLine(line: string, charsPerRow: number): number {
  const safeCols = Math.max(12, charsPerRow);
  return Math.max(1, Math.ceil(Math.max(1, line.length) / safeCols));
}

function buildEditPages(
  text: string,
  maxVisualRows: number,
  charsPerRow: number,
): EditPage[] {
  const lines = text.split('\n');
  if (lines.length === 0) return [{ startLine: 0, endLine: 1, label: 'LYRICS' }];

  const rowBudget = Math.max(1, maxVisualRows > 2 ? maxVisualRows - 1 : maxVisualRows);
  const totalVisualRows = lines.reduce(
    (sum, line) => sum + visualRowsForLine(line, charsPerRow),
    0,
  );
  if (totalVisualRows <= rowBudget) {
    return [{ startLine: 0, endLine: lines.length, label: 'ALL' }];
  }

  const pages: EditPage[] = [];
  let start = 0;
  let usedRows = 0;
  let sectionLabel = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isTag = isBracketOnlyLine(line);
    const rows = visualRowsForLine(line, charsPerRow);

    if (i > start && ((isTag && usedRows > 0) || usedRows + rows > rowBudget)) {
      pages.push({
        startLine: start,
        endLine: i,
        label: sectionLabel || `P${pages.length + 1}`,
      });
      start = i;
      usedRows = 0;
      if (isTag) sectionLabel = line.trim().toUpperCase();
    } else if (i === start && isTag) {
      sectionLabel = line.trim().toUpperCase();
    }
    usedRows += rows;
  }

  pages.push({
    startLine: start,
    endLine: lines.length,
    label: sectionLabel || `P${pages.length + 1}`,
  });
  return pages;
}

function globalCharToLineCol(lines: readonly string[], charPos: number): { line: number; col: number } {
  let remaining = Math.max(0, charPos);
  for (let i = 0; i < lines.length; i++) {
    if (remaining <= lines[i].length || i === lines.length - 1) {
      return { line: i, col: Math.min(remaining, lines[i].length) };
    }
    remaining -= lines[i].length + 1;
  }
  return { line: 0, col: 0 };
}

function lineColToLocalChar(
  lines: readonly string[],
  pageStartLine: number,
  pageEndLine: number,
  targetLine: number,
  targetCol: number,
): number {
  const clampedLine = Math.max(pageStartLine, Math.min(pageEndLine - 1, targetLine));
  let offset = 0;
  for (let i = pageStartLine; i < clampedLine; i++) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  return offset + Math.max(0, Math.min(lines[clampedLine]?.length ?? 0, targetCol));
}

export interface CanvasProps {
  languages?: Array<{ id: string; label: string }>;
  onExtractLyrics?: () => void;
  onAlignLyrics?: (customLyrics?: string) => void;
  onClose?: () => void;
  onOpenModal?: () => void;
  mode?: 'panel' | 'overlay';
  autoEdit?: boolean;
  onToggleLoop?: () => void;
  onOpenCreate?: () => void;
  onPagerMeta?: (meta: LyricsPagerMeta | null) => void;
  languageModalOpen?: boolean;
  onLanguageModalOpenChange?: (open: boolean) => void;
}

export const Canvas: React.FC<CanvasProps> = ({
  languages,
  onExtractLyrics,
  onAlignLyrics,
  onClose,
  onOpenModal,
  mode = 'panel',
  autoEdit = false,
  onToggleLoop,
  onOpenCreate,
  onPagerMeta,
  languageModalOpen,
  onLanguageModalOpenChange,
}) => {
  const identity = useContext(IdentityContext);
  const isMobile = useMobile();
  const songId = useDawStore((s) => s.songId);
  const songScore = useDawStore((s) => s.songScore);
  const playhead = useDawStore((s) => s.playhead);
  const lyrics = useDawStore((s) => s.lyrics ?? '');
  const vocalLanguage = useDawStore((s) => s.vocalLanguage);
  const hasExistingLyrics = useDawStore((s) => s.hasExistingLyrics);
  const isTranscribingLyrics = useDawStore((s) => s.isTranscribingLyrics);
  const lyricsAlignment = useDawStore((s) => s.lyricsAlignment ?? null);
  const isAligningLyrics = useDawStore((s) => s.isAligningLyrics);
  const setLyrics = useDawStore((s) => s.setLyrics);
  const setLyricsAlignment = useDawStore((s) => s.setLyricsAlignment);
  const setLyricsStatus = useDawStore((s) => s.setLyricsStatus);
  const setVocalLanguage = useDawStore((s) => s.setVocalLanguage);
  const selection = useDawStore((s) => s.selection);
  const setSelection = useDawStore((s) => s.setSelection);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const duration = useDawStore((s) => s.duration);
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);

  const triggerAlignLyrics = useCallback(
    async (customText?: string) => {
      const targetText = (customText ?? lyrics).trim();
      if (!targetText || targetText === '[Instrumental]') {
        toast.info('Add or extract lyrics first before syncing to timeline');
        return;
      }
      if (onAlignLyrics) {
        onAlignLyrics(targetText);
        return;
      }
      if (!songId || isAligningLyrics) return;

      const resolveActiveAddr = () => {
        const appState = useStore.getState();
        return (
          identity?.userAddress ||
          identity?.readAddress ||
          appState.userAddress ||
          appState.evmAddress ||
          appState.svmAddress ||
          ''
        ).trim();
      };

      const run = async (retry: boolean): Promise<void> => {
        let activeAddr = resolveActiveAddr();
        if (!activeAddr) {
          if (retry) {
            toast.error('Sign in to align lyrics with the timeline');
            return;
          }
          const unlocked = await openGate({
            steps: ['login', 'terms'],
            action: 'studio',
          });
          if (!unlocked) return;
          activeAddr = resolveActiveAddr();
          if (!activeAddr) {
            toast.error('Sign in to align lyrics with the timeline');
            return;
          }
        }

        setLyricsStatus({ isAligningLyrics: true });
        try {
          const res = await alignEditorLyrics(songId, {
            userAddress: activeAddr,
            lyrics: targetText,
            vocalLanguage: vocalLanguage || undefined,
          });
          if (res.alignment && Array.isArray(res.alignment.lines) && res.alignment.lines.length > 0) {
            setLyricsAlignment(res.alignment);
            setLyrics(targetText);
            toast.success('Lyrics synced with timeline');
          } else {
            toast.info('Could not align lyrics to audio');
          }
        } catch (err) {
          if (err instanceof UnpaidError) {
            setLyricsStatus({ isAligningLyrics: false });
            if (
              !retry &&
              (await openGate({
                steps: ['terms', 'funding'],
                action: 'studio',
                reason: 'Out of credits. Add credits to continue.',
                force: true,
              }))
            ) {
              return run(true);
            }
            return;
          }
          toast.error(sanitizeUiError(err, 'Could not sync lyrics to timeline'));
        } finally {
          setLyricsStatus({ isAligningLyrics: false });
        }
      };

      await run(false);
    },
    [
      lyrics,
      onAlignLyrics,
      identity?.userAddress,
      identity?.readAddress,
      songId,
      isAligningLyrics,
      setLyricsStatus,
      vocalLanguage,
      setLyricsAlignment,
      setLyrics,
    ],
  );

  const [isEditingLyricsCanvas, setIsEditingLyricsCanvas] = useState<boolean>(
    autoEdit || mode === 'overlay',
  );
  const [followPlayhead, setFollowPlayhead] = useState<boolean>(true);
  const [hasLocalLyricsEdit, setHasLocalLyricsEdit] = useState<boolean>(false);
  const [localLanguageModalOpen, setLocalLanguageModalOpen] = useState<boolean>(false);
  const [editPageIdx, setEditPageIdx] = useState<number>(0);
  const [wordFxOpen, setWordFxOpen] = useState<boolean>(false);
  const [activeWordIdx, setActiveWordIdx] = useState<number>(-1);
  const [wordFxDeviceId, setWordFxDeviceId] = useState<string>('');
  const [wordFxParamKey, setWordFxParamKey] = useState<string>('');
  const [wordFxPeakRaw, setWordFxPeakRaw] = useState<number | null>(null);
  const [wordFxRampMs, setWordFxRampMs] = useState<number>(30);
  const [wordFxDevicePage, setWordFxDevicePage] = useState<number>(0);
  const lyricsCanvasRef = useRef<HTMLTextAreaElement | null>(null);
  const wordAnchorRef = useRef<HTMLElement | null>(null);
  const wordFxBtnRef = useRef<HTMLButtonElement | null>(null);
  const { width: editorW, height: editorH } = useSize(lyricsCanvasRef);
  const [editMetrics, setEditMetrics] = useState<{ maxRows: number; charsPerRow: number }>({
    maxRows: mode === 'overlay' ? 14 : 6,
    charsPerRow: 42,
  });
  const editWheelAccumRef = useRef(0);
  const editWheelLastStepRef = useRef(0);
  const editWheelLastEvRef = useRef(0);

  const isLanguageModalOpen = languageModalOpen ?? localLanguageModalOpen;
  const setIsLanguageModalOpen = onLanguageModalOpenChange ?? setLocalLanguageModalOpen;

  useEffect(() => {
    setHasLocalLyricsEdit(false);
  }, [lyricsAlignment]);

  const isLyricsDirty = useMemo(
    () => isLyricsAlignmentDirty(lyrics, lyricsAlignment),
    [lyrics, lyricsAlignment],
  );

  const displayAlignment = useMemo(
    () => buildDisplayAlignment(lyrics, lyricsAlignment),
    [lyrics, lyricsAlignment],
  );

  const alignedWordSpans = useMemo<WordSpan[]>(() => {
    if (!displayAlignment) return [];
    const { sculpt: activeSculpt, clipStart, clipDuration: rawClipDuration } =
      resolveEffectiveLyricsSculpt(tracks);
    const clipDuration = duration || rawClipDuration || 60;
    return extractWordSpans(displayAlignment, clipDuration).map((sp) => {
      const startSec = mapSourceTimeToPlayheadTime(
        Math.max(0, sp.startSec),
        clipStart,
        clipDuration,
        activeSculpt,
      );
      const endSec = mapSourceTimeToPlayheadTime(
        Math.max(sp.startSec + 0.04, sp.endSec),
        clipStart,
        clipDuration,
        activeSculpt,
      );
      return {
        ...sp,
        startSec: Number(startSec.toFixed(4)),
        endSec: Number(Math.max(startSec + 0.04, endSec).toFixed(4)),
      };
    });
  }, [displayAlignment, tracks, duration]);

  const activeFxTrack = useMemo(
    () =>
      tracks.find((t) => t.id === selectedTrackId) ??
      resolveVocalTrack(tracks, selectedTrackId) ??
      tracks[0] ??
      null,
    [tracks, selectedTrackId],
  );

  const automatableDevices = useMemo<Device[]>(() => {
    if (!activeFxTrack) return [];
    return (activeFxTrack.devices ?? []).filter((d) => listAutomatableDeviceParams(d).length > 0);
  }, [activeFxTrack]);

  const activeWordSpan =
    activeWordIdx >= 0 && activeWordIdx < alignedWordSpans.length
      ? alignedWordSpans[activeWordIdx]
      : null;

  const selectedFxDevice = useMemo(
    () =>
      automatableDevices.find((d) => d.id === wordFxDeviceId) ?? automatableDevices[0] ?? null,
    [automatableDevices, wordFxDeviceId],
  );

  const selectedDeviceParams = useMemo(
    () => (selectedFxDevice ? listAutomatableDeviceParams(selectedFxDevice) : []),
    [selectedFxDevice],
  );

  const selectedParamSpec = useMemo(() => {
    if (!selectedFxDevice) return null;
    return (
      selectedDeviceParams.find((p) => p.paramKey === wordFxParamKey) ??
      resolveWordTargetParam(selectedFxDevice) ??
      selectedDeviceParams[0] ??
      null
    );
  }, [selectedFxDevice, selectedDeviceParams, wordFxParamKey]);

  const commitWordDeviceThrow = useCallback(
    (
      device: Device,
      span: WordSpan,
      opts?: { paramKey?: string; peakRaw?: number },
    ) => {
      if (!activeFxTrack) return;
      const st = useDawStore.getState();
      const target = resolveWordTargetParam(device, opts?.paramKey);
      if (!target) {
        toast.info(`No automatable parameter on ${device.name}`);
        return;
      }
      const laneParam = `device:${device.id}:${target.paramKey}`;
      const existingLane = st.automationLanes.find(
        (l) => l.trackId === activeFxTrack.id && l.param === laneParam,
      );
      const result = applyWordTargetedAutomation({
        trackId: activeFxTrack.id,
        device,
        paramKey: target.paramKey,
        startSec: span.startSec,
        endSec: span.endSec,
        peakRaw: opts?.peakRaw,
        rampSec: wordFxRampMs / 1000,
        existingLane,
        totalDuration: Math.max(st.duration || duration || 0, span.endSec + 0.5),
        autoMode: activeFxTrack.autoMode,
      });

      st.pushHistory();
      if (result.isWetParam && !existingLane) {
        st.updateTrackDevice(activeFxTrack.id, device.id, {
          enabled: true,
          bypassed: false,
          params: { [result.paramKey]: result.baseRaw },
        });
      } else if (!device.enabled || device.bypassed) {
        st.updateTrackDevice(activeFxTrack.id, device.id, {
          enabled: true,
          bypassed: false,
        });
      }
      st.upsertAutomationLane(result.lane);
      st.setAutomationVisible(true);
      dawEngine.setAutomationLane(result.lane, device.kind, device.pluginId);
      toast.success(`Scoped ${device.name} · ${result.paramName} on "${span.word}"`);
    },
    [activeFxTrack, wordFxRampMs, duration],
  );

  const handleQuickMountWordFx = useCallback(
    (kind: DeviceKind, span: WordSpan) => {
      if (!activeFxTrack) return;
      const st = useDawStore.getState();
      let dev = (st.tracks.find((t) => t.id === activeFxTrack.id)?.devices ?? []).find(
        (d) => d.kind === kind,
      );
      if (!dev) {
        dev = st.addTrackDevice(activeFxTrack.id, kind);
      }
      setWordFxDeviceId(dev.id);
      const target = resolveWordTargetParam(dev);
      if (target) {
        setWordFxParamKey(target.paramKey);
        setWordFxPeakRaw(target.peakRaw);
      }
      commitWordDeviceThrow(dev, span);
    },
    [activeFxTrack, commitWordDeviceThrow],
  );

  const openWordFxForSpanIdx = useCallback(
    (idx: number, anchorEl: HTMLElement | null) => {
      if (idx < 0 || idx >= alignedWordSpans.length) return;
      wordAnchorRef.current = anchorEl ?? wordFxBtnRef.current;
      setActiveWordIdx(idx);
      const firstDev = automatableDevices[0] ?? null;
      if (firstDev) {
        setWordFxDeviceId(firstDev.id);
        const param = resolveWordTargetParam(firstDev);
        setWordFxParamKey(param?.paramKey ?? '');
        setWordFxPeakRaw(param?.peakRaw ?? null);
      } else {
        setWordFxDeviceId('');
        setWordFxParamKey('');
        setWordFxPeakRaw(null);
      }
      setWordFxDevicePage(0);
      setWordFxOpen(true);
    },
    [alignedWordSpans.length, automatableDevices],
  );

  const handleWordSurfaceClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (alignedWordSpans.length === 0) return;
      const wordEl = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        '.toolbox-lyrics-sync-word',
      );
      if (!wordEl) return;
      const clickedText = (wordEl.textContent ?? '').trim();
      if (!clickedText) return;
      const curSec = useDawStore.getState().playhead;

      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = 0; i < alignedWordSpans.length; i++) {
        const sp = alignedWordSpans[i];
        if (sp.word.trim() !== clickedText) continue;
        const dist = Math.abs(sp.startSec - curSec);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) {
        for (let i = 0; i < alignedWordSpans.length; i++) {
          const dist = Math.abs(alignedWordSpans[i].startSec - curSec);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
      }
      if (bestIdx >= 0) {
        openWordFxForSpanIdx(bestIdx, wordEl);
      }
    },
    [alignedWordSpans, openWordFxForSpanIdx],
  );

  const handleOpenNearestWordFx = useCallback(() => {
    if (alignedWordSpans.length === 0) return;
    if (wordFxOpen) {
      setWordFxOpen(false);
      return;
    }
    const curSec = useDawStore.getState().playhead;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < alignedWordSpans.length; i++) {
      const sp = alignedWordSpans[i];
      if (curSec >= sp.startSec && curSec <= sp.endSec) {
        bestIdx = i;
        break;
      }
      const dist = Math.abs(sp.startSec - curSec);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    openWordFxForSpanIdx(bestIdx, wordFxBtnRef.current);
  }, [alignedWordSpans, wordFxOpen, openWordFxForSpanIdx]);

  const hasLyricsText = lyrics.trim().length > 0;
  const isShowingLyricsEditor = isEditingLyricsCanvas || !displayAlignment;

  // Measure textarea exact line & column budget dynamically (0% hardcoding, 0px internal scroll)
  useLayoutEffect(() => {
    if (!isShowingLyricsEditor) return;
    const el = lyricsCanvasRef.current;
    if (!el || typeof window === 'undefined') return;
    const cs = window.getComputedStyle(el);
    const fontSize = parseFloat(cs.fontSize) || 13;
    const parsedLineH = parseFloat(cs.lineHeight);
    const lineHeightPx = Number.isFinite(parsedLineH) && parsedLineH > 0 ? parsedLineH : fontSize * 1.45;
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const availH = Math.max(0, el.clientHeight - padY);
    const availW = Math.max(0, el.clientWidth - padX);
    if (availH <= 0 || availW <= 0) return;

    const maxRows = Math.max(2, Math.floor(availH / lineHeightPx));
    const charWidthPx = fontSize * 0.62;
    const charsPerRow = Math.max(16, Math.floor(availW / charWidthPx));

    setEditMetrics((prev) =>
      prev.maxRows === maxRows && Math.abs(prev.charsPerRow - charsPerRow) < 2
        ? prev
        : { maxRows, charsPerRow },
    );
  }, [isShowingLyricsEditor, editorW, editorH, mode]);

  const allLyricsLines = useMemo(() => lyrics.split('\n'), [lyrics]);
  const editPages = useMemo(
    () => buildEditPages(lyrics, editMetrics.maxRows, editMetrics.charsPerRow),
    [lyrics, editMetrics.maxRows, editMetrics.charsPerRow],
  );
  const safeEditPageIdx = Math.max(0, Math.min(editPages.length - 1, editPageIdx));
  const activeEditPage = editPages[safeEditPageIdx] ?? {
    startLine: 0,
    endLine: allLyricsLines.length,
    label: 'LYRICS',
  };
  const activePageText = useMemo(
    () => allLyricsLines.slice(activeEditPage.startLine, activeEditPage.endLine).join('\n'),
    [allLyricsLines, activeEditPage.startLine, activeEditPage.endLine],
  );

  const handlePrevEditPage = useCallback(() => {
    setEditPageIdx((prev) => Math.max(0, prev - 1));
  }, []);

  const handleNextEditPage = useCallback(() => {
    setEditPageIdx((prev) => Math.min(editPages.length - 1, prev + 1));
  }, [editPages.length]);

  const editPagerRef = useRef({
    totalPages: editPages.length,
    onPrev: handlePrevEditPage,
    onNext: handleNextEditPage,
  });
  editPagerRef.current = {
    totalPages: editPages.length,
    onPrev: handlePrevEditPage,
    onNext: handleNextEditPage,
  };

  useEffect(() => {
    if (!isShowingLyricsEditor) return;
    return bindWheel(lyricsCanvasRef.current, (event) => {
      const { totalPages: pages, onNext, onPrev } = editPagerRef.current;
      if (pages <= 1) return;
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
      const dy = event.deltaY * scale;
      const dx = event.deltaX * scale;
      if (Math.abs(dy) === 0 || Math.abs(dx) > Math.abs(dy)) return;
      event.preventDefault();
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - editWheelLastStepRef.current < EDIT_WHEEL_COOLDOWN_MS) {
        editWheelAccumRef.current = 0;
        editWheelLastEvRef.current = now;
        return;
      }
      if (
        now - editWheelLastEvRef.current > EDIT_WHEEL_IDLE_RESET_MS ||
        editWheelAccumRef.current * dy < 0
      ) {
        editWheelAccumRef.current = 0;
      }
      editWheelLastEvRef.current = now;
      editWheelAccumRef.current += dy;
      if (Math.abs(editWheelAccumRef.current) >= EDIT_WHEEL_STEP_PX) {
        if (editWheelAccumRef.current > 0) onNext();
        else onPrev();
        editWheelAccumRef.current = 0;
        editWheelLastStepRef.current = now;
      }
    });
  }, [isShowingLyricsEditor]);

  const pendingEditTargetRef = useRef<{
    startLine: number;
    startCol: number;
    endLine: number;
    endCol: number;
  } | null>(null);

  const applyEditFocus = useCallback(
    (
      el: HTMLTextAreaElement,
      target: { startLine: number; startCol: number; endLine: number; endCol: number },
    ) => {
      const page = editPages[safeEditPageIdx];
      if (!page) return;
      const localStart = lineColToLocalChar(
        allLyricsLines,
        page.startLine,
        page.endLine,
        target.startLine,
        target.startCol,
      );
      const localEnd = lineColToLocalChar(
        allLyricsLines,
        page.startLine,
        page.endLine,
        target.endLine,
        target.endCol,
      );
      const maxLen = el.value.length;
      const safeStart = Math.max(0, Math.min(maxLen, localStart));
      const safeEnd = Math.max(safeStart, Math.min(maxLen, localEnd));
      el.focus({ preventScroll: true });
      el.setSelectionRange(safeStart, safeEnd);
    },
    [allLyricsLines, editPages, safeEditPageIdx],
  );

  useLayoutEffect(() => {
    if (!isEditingLyricsCanvas || !pendingEditTargetRef.current) return;
    const target = pendingEditTargetRef.current;
    const targetPageIdx = editPages.findIndex(
      (p) => target.startLine >= p.startLine && target.startLine < p.endLine,
    );
    if (targetPageIdx >= 0 && targetPageIdx !== safeEditPageIdx) {
      setEditPageIdx(targetPageIdx);
      return;
    }
    const el = lyricsCanvasRef.current;
    if (el) applyEditFocus(el, target);
    const rafId = requestAnimationFrame(() => {
      if (lyricsCanvasRef.current && pendingEditTargetRef.current) {
        applyEditFocus(lyricsCanvasRef.current, pendingEditTargetRef.current);
        pendingEditTargetRef.current = null;
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [isEditingLyricsCanvas, lyrics, editPages, safeEditPageIdx, applyEditFocus]);

  const startEditingLyrics = (preferredLineIdx?: number) => {
    const activeAlign = displayAlignment;
    let textToEdit = lyrics;
    if (!textToEdit.trim() && activeAlign && activeAlign.lines.length > 0) {
      const canonical = activeAlign.lines.map((l) => l.text).join('\n');
      if (canonical) {
        textToEdit = canonical;
        setLyrics(canonical);
      }
    }

    let targetStartIdx = 0;
    let targetEndIdx = 0;
    const alignLines = activeAlign?.lines ?? [];

    const storeState = useDawStore.getState();
    const { sculpt: activeSculpt, clipStart, clipDuration: rawClipDuration } =
      resolveEffectiveLyricsSculpt(storeState.tracks);
    const clipDuration = storeState.duration || rawClipDuration || 0;

    if (typeof preferredLineIdx === 'number' && preferredLineIdx >= 0) {
      targetStartIdx = preferredLineIdx;
      targetEndIdx = preferredLineIdx;
      const targetLine = alignLines[preferredLineIdx];
      if (targetLine && targetLine.start !== null) {
        const rawEnd =
          targetLine.end !== null && targetLine.end > targetLine.start + 0.25
            ? targetLine.end
            : targetLine.start + 2.0;
        const pStart = mapSourceTimeToPlayheadTime(
          Math.max(0, targetLine.start),
          clipStart,
          clipDuration || 60,
          activeSculpt,
        );
        const pEnd = mapSourceTimeToPlayheadTime(
          Math.max(targetLine.start + 0.5, rawEnd),
          clipStart,
          clipDuration || 60,
          activeSculpt,
        );
        storeState.setSelection({
          start: Number(pStart.toFixed(3)),
          end: Number(pEnd.toFixed(3)),
        });
      }
    } else if (selection && alignLines.length > 0) {
      const selStart = mapPlayheadTimeToSourceTime(
        selection.start,
        clipStart,
        clipDuration,
        activeSculpt,
      );
      const selEnd = mapPlayheadTimeToSourceTime(
        selection.end,
        clipStart,
        clipDuration,
        activeSculpt,
      );
      const overlapping: number[] = [];
      alignLines.forEach((l, idx) => {
        if (
          !l.isTag &&
          l.start !== null &&
          l.end !== null &&
          l.end >= selStart &&
          l.start <= selEnd
        ) {
          overlapping.push(idx);
        }
      });
      if (overlapping.length > 0) {
        targetStartIdx = overlapping[0];
        targetEndIdx = overlapping[overlapping.length - 1];
      }
    }

    const rawTextLines = textToEdit.split('\n');
    const clampedStart = Math.max(0, Math.min(rawTextLines.length - 1, targetStartIdx));
    const clampedEnd = Math.max(clampedStart, Math.min(rawTextLines.length - 1, targetEndIdx));
    const pagesForTarget = buildEditPages(textToEdit, editMetrics.maxRows, editMetrics.charsPerRow);
    const pageIdxForTarget = pagesForTarget.findIndex(
      (p) => clampedStart >= p.startLine && clampedStart < p.endLine,
    );
    if (pageIdxForTarget >= 0) {
      setEditPageIdx(pageIdxForTarget);
    }

    pendingEditTargetRef.current = {
      startLine: clampedStart,
      startCol: 0,
      endLine: clampedEnd,
      endCol: rawTextLines[clampedEnd]?.length ?? 0,
    };
    setIsEditingLyricsCanvas(true);
  };

  useEffect(() => {
    if (autoEdit || mode === 'overlay') {
      startEditingLyrics();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoEdit, mode]);

  const finishEditingLyrics = () => {
    const shouldAlign = hasLocalLyricsEdit && isLyricsDirty;
    pendingEditTargetRef.current = null;
    setIsEditingLyricsCanvas(false);
    setHasLocalLyricsEdit(false);
    if (shouldAlign && lyrics.trim().length > 0) {
      void triggerAlignLyrics(lyrics);
    }
  };

  useEffect(() => {
    if (!isShowingLyricsEditor) return;
    if (editPages.length > 1) {
      onPagerMeta?.({
        page: safeEditPageIdx + 1,
        totalPages: editPages.length,
        onPrev: handlePrevEditPage,
        onNext: handleNextEditPage,
      });
    } else {
      onPagerMeta?.(null);
    }
  }, [
    isShowingLyricsEditor,
    editPages.length,
    safeEditPageIdx,
    handlePrevEditPage,
    handleNextEditPage,
    onPagerMeta,
  ]);

  const isEditingRef = useRef(isEditingLyricsCanvas);
  isEditingRef.current = isEditingLyricsCanvas;
  const hasLocalEditRef = useRef(hasLocalLyricsEdit);
  hasLocalEditRef.current = hasLocalLyricsEdit;

  useEffect(() => {
    const editorFocused =
      typeof document !== 'undefined' &&
      lyricsCanvasRef.current !== null &&
      document.activeElement === lyricsCanvasRef.current;
    if (
      mode !== 'overlay' &&
      lyricsAlignment?.lines?.length &&
      !isEditingRef.current &&
      !hasLocalEditRef.current &&
      !editorFocused
    ) {
      setIsEditingLyricsCanvas(false);
    }
  }, [lyricsAlignment, mode]);

  const prevIsPlayingRef = useRef(isPlaying);
  useEffect(() => {
    const startedPlaying = !prevIsPlayingRef.current && isPlaying;
    prevIsPlayingRef.current = isPlaying;
    // Never clobber an active edit session when pressing Play to audition timing!
    const editorFocused =
      typeof document !== 'undefined' &&
      lyricsCanvasRef.current !== null &&
      document.activeElement === lyricsCanvasRef.current;
    if (
      startedPlaying &&
      displayAlignment &&
      mode !== 'overlay' &&
      !isEditingRef.current &&
      !hasLocalEditRef.current &&
      !editorFocused
    ) {
      setFollowPlayhead(true);
    }
  }, [isPlaying, displayAlignment, mode]);

  const handlePageTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextSlice = e.target.value;
    const caretInSlice = e.target.selectionStart ?? nextSlice.length;
    const sliceLines = nextSlice.split('\n');
    const nextFullLines = [
      ...allLyricsLines.slice(0, activeEditPage.startLine),
      ...sliceLines,
      ...allLyricsLines.slice(activeEditPage.endLine),
    ];
    const nextFullText = nextFullLines.join('\n');
    const localPos = globalCharToLineCol(sliceLines, caretInSlice);
    const globalLine = activeEditPage.startLine + localPos.line;
    const nextPages = buildEditPages(nextFullText, editMetrics.maxRows, editMetrics.charsPerRow);
    const nextPageIdx = nextPages.findIndex(
      (p) => globalLine >= p.startLine && globalLine < p.endLine,
    );

    setIsEditingLyricsCanvas(true);
    setHasLocalLyricsEdit(true);
    if (nextPageIdx >= 0 && nextPageIdx !== safeEditPageIdx) {
      pendingEditTargetRef.current = {
        startLine: globalLine,
        startCol: localPos.col,
        endLine: globalLine,
        endCol: localPos.col,
      };
      setEditPageIdx(nextPageIdx);
    }
    setLyrics(nextFullText);
  };

  const insertSectionTag = (tag: string) => {
    const el = lyricsCanvasRef.current;
    const isFocused = typeof document !== 'undefined' && document.activeElement === el;
    setHasLocalLyricsEdit(true);
    if (!isEditingLyricsCanvas) {
      setIsEditingLyricsCanvas(true);
    }
    if (el && isFocused) {
      const start = el.selectionStart ?? activePageText.length;
      const end = el.selectionEnd ?? activePageText.length;
      const before = activePageText.slice(0, start);
      const after = activePageText.slice(end);
      const prefix = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
      const suffix = after.startsWith('\n') ? '' : '\n';
      const nextSlice = `${before}${prefix}${tag}${suffix}${after}`;
      const cursorInSlice = before.length + prefix.length + tag.length + suffix.length;
      const sliceLines = nextSlice.split('\n');
      const nextFullLines = [
        ...allLyricsLines.slice(0, activeEditPage.startLine),
        ...sliceLines,
        ...allLyricsLines.slice(activeEditPage.endLine),
      ];
      const localPos = globalCharToLineCol(sliceLines, cursorInSlice);
      const globalLine = activeEditPage.startLine + localPos.line;
      pendingEditTargetRef.current = {
        startLine: globalLine,
        startCol: localPos.col,
        endLine: globalLine,
        endCol: localPos.col,
      };
      setLyrics(nextFullLines.join('\n'));
      return;
    }

    const activeAlign = displayAlignment;
    const baseText =
      lyrics.trim().length > 0
        ? lyrics
        : activeAlign && activeAlign.lines.length > 0
          ? activeAlign.lines.map((l) => l.text).join('\n')
          : '';
    const rawLines = baseText.split('\n');
    let insertLineIdx = rawLines.length;
    if (selection && activeAlign && activeAlign.lines.length > 0) {
      const storeState = useDawStore.getState();
      const { sculpt: activeSculpt, clipStart, clipDuration: rawClipDuration } =
        resolveEffectiveLyricsSculpt(storeState.tracks);
      const clipDuration = storeState.duration || rawClipDuration || 60;
      const selStart = mapPlayheadTimeToSourceTime(
        selection.start,
        clipStart,
        clipDuration,
        activeSculpt,
      );
      const selEnd = mapPlayheadTimeToSourceTime(
        selection.end,
        clipStart,
        clipDuration,
        activeSculpt,
      );
      const matchIdx = activeAlign.lines.findIndex(
        (l) =>
          !l.isTag &&
          l.start !== null &&
          l.end !== null &&
          l.end >= selStart &&
          l.start <= selEnd,
      );
      if (matchIdx >= 0) {
        insertLineIdx = matchIdx;
      }
    }
    if (insertLineIdx < rawLines.length && baseText.trim().length > 0) {
      const nextLines = [...rawLines.slice(0, insertLineIdx), tag, ...rawLines.slice(insertLineIdx)];
      pendingEditTargetRef.current = {
        startLine: insertLineIdx + 1,
        startCol: 0,
        endLine: insertLineIdx + 1,
        endCol: 0,
      };
      setLyrics(nextLines.join('\n'));
    } else {
      const prefix = baseText.trim().length > 0 ? `${baseText.trimEnd()}\n` : '';
      const next = `${prefix}${tag}\n`;
      const nextLines = next.split('\n');
      pendingEditTargetRef.current = {
        startLine: nextLines.length - 1,
        startCol: 0,
        endLine: nextLines.length - 1,
        endCol: 0,
      };
      setLyrics(next);
    }
  };

  return (
    <aside
      data-guide="board.lyrics-document"
      tabIndex={-1}
      className={`toolbox-lyrics-sidepanel ${
        mode === 'overlay' ? 'is-overlay-mode' : 'is-panel-mode'
      }`}
      aria-label="Lyrics Canvas"
    >
      {mode === 'overlay' && (
        <div className="toolbox-lyrics-sidepanel-header">
          <div className="toolbox-lyrics-sidepanel-title-wrap">
            <span className="toolbox-lyrics-sidepanel-title">LYRICS & STRUCTURE</span>
          </div>
          <div className="toolbox-lyrics-sidepanel-actions">
            <Tooltip
              title={
                isShowingLyricsEditor ? 'Switch to synced timeline view' : 'Edit lyrics text'
              }
            >
              <button
                type="button"
                className={`toolbox-lyrics-mode-btn is-overlay-toggle ${isShowingLyricsEditor ? 'active' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isShowingLyricsEditor && displayAlignment) {
                    finishEditingLyrics();
                  } else {
                    startEditingLyrics();
                  }
                }}
                aria-label="Edit lyrics"
              >
                <Pencil size={12} />
                <span>EDIT</span>
              </button>
            </Tooltip>
            <Tooltip title="Save & finish editing">
              <button
                type="button"
                className="toolbox-lyrics-mode-btn is-overlay-done"
                onClick={(e) => {
                  e.stopPropagation();
                  finishEditingLyrics();
                  onClose?.();
                }}
                aria-label="Done editing"
              >
                <Check size={12} />
                <span>DONE</span>
              </button>
            </Tooltip>
          </div>
        </div>
      )}

      <div className="lyrics-toolbar">
        <div className="lyrics-toolbar-tags">
          {PRIMARY_STRUCTURE_TAGS.map((token, idx) => (
            <Tooltip key={token} title={token} description={getTagDescription(token)}>
              <button
                type="button"
                className={`toolbox-lyrics-tag-btn ${idx >= 2 ? 'lyrics-tag-extra' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertSectionTag(token)}
              >
                {isShowingLyricsEditor ? `+${token}` : token}
              </button>
            </Tooltip>
          ))}
        </div>
        <div className="lyrics-toolbar-right">
          {!isShowingLyricsEditor && alignedWordSpans.length > 0 && (
            <Tooltip
              title="Word FX"
              description="Click any word pill or open here to scope a 4-point FX throw to that word"
            >
              <button
                ref={wordFxBtnRef}
                type="button"
                className={`lyrics-wordfx-btn ${wordFxOpen ? 'is-on' : ''}`}
                aria-haspopup="dialog"
                aria-expanded={wordFxOpen}
                aria-label="Word-targeted FX"
                onClick={handleOpenNearestWordFx}
              >
                <SlidersHorizontal size={11} />
                <span>FX</span>
              </button>
            </Tooltip>
          )}
          <Tooltip
            title={followPlayhead ? 'Follow Playhead (ON)' : 'Follow Playhead (OFF)'}
            description="Automatically turn lyrics pages to track playback"
          >
            <button
              type="button"
              className={`lyrics-follow-btn ${followPlayhead ? 'is-on' : ''}`}
              onClick={() => setFollowPlayhead((prev) => !prev)}
              aria-pressed={followPlayhead}
            >
              <span className="lyrics-follow-full">FOLLOW PLAYHEAD</span>
              <span className="lyrics-follow-short">FOLLOW</span>
            </button>
          </Tooltip>
        </div>
      </div>

      {!isShowingLyricsEditor && displayAlignment ? (
        <div className="lyrics-sync-host" onClick={handleWordSurfaceClick}>
          <Highlight
            alignment={displayAlignment}
            selection={selection}
            followPlayhead={followPlayhead}
            onFollowChange={setFollowPlayhead}
            onStartEdit={(lineIdx) => startEditingLyrics(lineIdx)}
            onToggleLoop={onToggleLoop}
            onOpenCreate={onOpenCreate}
            onPagerMeta={onPagerMeta}
          />
        </div>
      ) : (
        <div className="toolbox-lyrics-editor-wrap">
          <textarea
            ref={lyricsCanvasRef}
            className="toolbox-lyrics-canvas"
            wrap="soft"
            rows={4}
            placeholder={
              isTranscribingLyrics
                ? 'Extracting lyrics from vocals...'
                : hasExistingLyrics
                  ? 'Edit lyrics...'
                  : isEditingLyricsCanvas
                    ? 'Write lyrics or tap +[Verse] / +[Chorus] above...'
                    : 'No lyrics yet — start typing or extract from vocals'
            }
            value={activePageText}
            onFocus={() => setIsEditingLyricsCanvas(true)}
            onChange={handlePageTextChange}
          />
          <div className="toolbox-lyrics-sidepanel-footer">
            <div className="lyrics-edit-footer-left">
              {displayAlignment ? (
                <>
                  <Tooltip title="Done editing" description="Return to synced playback view and re-sync if changed">
                    <button
                      type="button"
                      className="toolbox-lyrics-mode-btn is-edit-pill active"
                      onClick={finishEditingLyrics}
                    >
                      <Check size={11} />
                      <span>DONE</span>
                    </button>
                  </Tooltip>
                  {onExtractLyrics && (
                    <Tooltip title="Transcribe vocals" description="Re-transcribe lyrics and word timestamps from track vocals">
                      <button
                        type="button"
                        className="toolbox-lyrics-mode-btn is-edit-pill"
                        disabled={isTranscribingLyrics || isAligningLyrics}
                        onClick={onExtractLyrics}
                      >
                        <Sparkles size={11} />
                        <span>{isTranscribingLyrics ? 'TRANSCRIBING...' : 'TRANSCRIBE'}</span>
                      </button>
                    </Tooltip>
                  )}
                </>
              ) : onExtractLyrics || hasLyricsText ? (
                <>
                  {onExtractLyrics && (
                    <Tooltip title="Transcribe vocals" description="Transcribe lyrics and word timestamps directly from track vocals">
                      <button
                        type="button"
                        className="toolbox-lyrics-mode-btn is-edit-pill active"
                        disabled={isTranscribingLyrics || isAligningLyrics}
                        onClick={onExtractLyrics}
                      >
                        <Sparkles size={11} />
                        <span>{isTranscribingLyrics ? 'TRANSCRIBING...' : 'TRANSCRIBE'}</span>
                      </button>
                    </Tooltip>
                  )}
                  {hasLyricsText && (
                    <Tooltip title="Align text" description="Align your edited lyrics text to vocal timestamps">
                      <button
                        type="button"
                        className="toolbox-lyrics-mode-btn is-edit-pill"
                        disabled={isAligningLyrics || isTranscribingLyrics}
                        onClick={() => void triggerAlignLyrics(lyrics)}
                      >
                        <Check size={11} />
                        <span>{isAligningLyrics ? 'ALIGNING...' : 'ALIGN TEXT'}</span>
                      </button>
                    </Tooltip>
                  )}
                </>
              ) : (
                <span className="lyrics-editor-hint">PLAIN TEXT</span>
              )}
              {mode === 'panel' && !isMobile && onOpenCreate && (() => {
                const probeTime = selection ? (selection.start + selection.end) / 2 : playhead;
                const hasNamedEditPage =
                  activeEditPage.label !== 'ALL' && !activeEditPage.label.startsWith('P');
                const pageKey = hasNamedEditPage
                  ? formatSectionLabel(activeEditPage.label).toLowerCase()
                  : '';
                const scoreSections = songScore?.sections ?? [];
                const pageMatchedScoreSection = hasNamedEditPage
                  ? scoreSections.find(
                      (sec) => formatSectionLabel(sec.label).toLowerCase() === pageKey,
                    ) ??
                    scoreSections.find((sec) => {
                      const k = formatSectionLabel(sec.label).toLowerCase();
                      return k.startsWith(pageKey) || pageKey.startsWith(k);
                    })
                  : undefined;

                let pageTagRange: { start: number; end: number } | undefined;
                if (hasNamedEditPage && !pageMatchedScoreSection && displayAlignment?.lines?.length) {
                  const tagRanges = computeTagRanges(displayAlignment.lines);
                  for (const [lineIdx, range] of tagRanges.entries()) {
                    const line = displayAlignment.lines[lineIdx];
                    if (!line) continue;
                    const tagKey = formatSectionLabel(line.text).toLowerCase();
                    if (
                      (lineIdx >= activeEditPage.startLine && lineIdx < activeEditPage.endLine) ||
                      tagKey === pageKey
                    ) {
                      pageTagRange = range;
                      break;
                    }
                  }
                }

                const fallbackScoreSection =
                  scoreSections.find((sec) => probeTime >= sec.startSec && probeTime <= sec.endSec) ??
                  scoreSections[0];
                const resolvedRange = pageMatchedScoreSection
                  ? { start: pageMatchedScoreSection.startSec, end: pageMatchedScoreSection.endSec }
                  : pageTagRange
                    ? pageTagRange
                    : fallbackScoreSection
                      ? { start: fallbackScoreSection.startSec, end: fallbackScoreSection.endSec }
                      : null;
                const rawPageTag = hasNamedEditPage
                  ? activeEditPage.label
                  : fallbackScoreSection?.label || 'Section';
                const activeSectionLabel = formatSectionLabel(rawPageTag);
                return (
                  <Tooltip
                    title={`Repaint ${activeSectionLabel}`}
                    description="Open AI Edit targeted to this song section"
                  >
                    <button
                      type="button"
                      className="toolbox-lyrics-mode-btn is-edit-pill deck-desktop-only"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (
                          resolvedRange &&
                          resolvedRange.end > resolvedRange.start &&
                          (hasNamedEditPage || !selection)
                        ) {
                          setSelection({
                            start: Number(resolvedRange.start.toFixed(2)),
                            end: Number(resolvedRange.end.toFixed(2)),
                          });
                        }
                        onOpenCreate();
                      }}
                    >
                      <span>✦ Repaint {activeSectionLabel}</span>
                    </button>
                  </Tooltip>
                );
              })()}
              {mode === 'panel' && onOpenModal && (
                <Tooltip title="Full-bleed lyrics editor" description="Open expanded lyrics & structure view">
                  <button
                    type="button"
                    className="lyrics-pager-btn lyrics-edit-expand-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenModal();
                    }}
                    aria-label="Expand lyrics editor"
                  >
                    <Maximize2 size={11} />
                  </button>
                </Tooltip>
              )}
            </div>

            {editPages.length > 1 && (
              <div className="lyrics-pager" role="group" aria-label="Lyrics edit sections">
                <Tooltip
                  title="Previous section"
                  description={
                    safeEditPageIdx > 0
                      ? `Edit section ${safeEditPageIdx} of ${editPages.length}`
                      : 'First section'
                  }
                >
                  <button
                    type="button"
                    className="lyrics-pager-btn"
                    disabled={safeEditPageIdx <= 0}
                    onClick={handlePrevEditPage}
                    aria-label="Previous lyrics section"
                  >
                    ‹
                  </button>
                </Tooltip>
                <span className="lyrics-pager-count">
                  {activeEditPage.label !== 'ALL' && !activeEditPage.label.startsWith('P')
                    ? `${activeEditPage.label} · ${safeEditPageIdx + 1}/${editPages.length}`
                    : `${safeEditPageIdx + 1}/${editPages.length}`}
                </span>
                <Tooltip
                  title="Next section"
                  description={
                    safeEditPageIdx < editPages.length - 1
                      ? `Edit section ${safeEditPageIdx + 2} of ${editPages.length}`
                      : 'Last section'
                  }
                >
                  <button
                    type="button"
                    className="lyrics-pager-btn"
                    disabled={safeEditPageIdx >= editPages.length - 1}
                    onClick={handleNextEditPage}
                    aria-label="Next lyrics section"
                  >
                    ›
                  </button>
                </Tooltip>
              </div>
            )}

            <span className="toolbox-lyrics-footer-time">
              {duration > 0 ? clock(duration) : '0:00.0'}
            </span>
          </div>
        </div>
      )}

      <Popover
        open={wordFxOpen && Boolean(activeWordSpan)}
        onClose={() => setWordFxOpen(false)}
        anchorRef={wordAnchorRef}
        placement="top"
        align="center"
        mobileSheet
        sheetTitle={
          activeWordSpan ? `WORD FX · "${activeWordSpan.word}"` : 'WORD FX'
        }
        className="lyrics-wfx-popover"
        role="dialog"
        ariaLabel="Word-targeted FX throw"
      >
        {activeWordSpan && (
          <div className="lyrics-wfx-body" onClick={(e) => e.stopPropagation()}>
            <div className="lyrics-wfx-head">
              <div className="lyrics-wfx-word-nav">
                <button
                  type="button"
                  className="lyrics-pager-btn"
                  disabled={activeWordIdx <= 0}
                  aria-label="Previous word"
                  onClick={() => setActiveWordIdx((i) => Math.max(0, i - 1))}
                >
                  <ChevronLeft size={11} />
                </button>
                <span className="lyrics-wfx-word-chip">&ldquo;{activeWordSpan.word}&rdquo;</span>
                <button
                  type="button"
                  className="lyrics-pager-btn"
                  disabled={activeWordIdx >= alignedWordSpans.length - 1}
                  aria-label="Next word"
                  onClick={() =>
                    setActiveWordIdx((i) => Math.min(alignedWordSpans.length - 1, i + 1))
                  }
                >
                  <ChevronRight size={11} />
                </button>
              </div>
              <span className="lyrics-wfx-meta">
                {clock(activeWordSpan.startSec)}–{clock(activeWordSpan.endSec)}
                {activeFxTrack ? ` · ${activeFxTrack.name}` : ''}
              </span>
            </div>

            {automatableDevices.length > 0 && (() => {
              const totalDevPages = Math.max(
                1,
                Math.ceil(automatableDevices.length / WORD_FX_DEVICES_PER_PAGE),
              );
              const safeDevPage = Math.min(wordFxDevicePage, totalDevPages - 1);
              const pageDevs = automatableDevices.slice(
                safeDevPage * WORD_FX_DEVICES_PER_PAGE,
                (safeDevPage + 1) * WORD_FX_DEVICES_PER_PAGE,
              );
              return (
                <div className="lyrics-wfx-section">
                  <div className="lyrics-wfx-section-head">
                    <span className="lyrics-wfx-label">TRACK FX (1-CLICK THROW)</span>
                    {totalDevPages > 1 && (
                      <div className="lyrics-pager">
                        <button
                          type="button"
                          className="lyrics-pager-btn"
                          disabled={safeDevPage <= 0}
                          aria-label="Previous devices"
                          onClick={() => setWordFxDevicePage((p) => Math.max(0, p - 1))}
                        >
                          ‹
                        </button>
                        <span className="lyrics-pager-count">
                          {safeDevPage + 1}/{totalDevPages}
                        </span>
                        <button
                          type="button"
                          className="lyrics-pager-btn"
                          disabled={safeDevPage >= totalDevPages - 1}
                          aria-label="Next devices"
                          onClick={() =>
                            setWordFxDevicePage((p) => Math.min(totalDevPages - 1, p + 1))
                          }
                        >
                          ›
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="lyrics-wfx-dev-grid">
                    {pageDevs.map((dev) => {
                      const active = selectedFxDevice?.id === dev.id;
                      return (
                        <button
                          key={dev.id}
                          type="button"
                          className={`lyrics-wfx-pill ${active ? 'is-selected' : ''}`}
                          onClick={() => {
                            setWordFxDeviceId(dev.id);
                            const param = resolveWordTargetParam(dev);
                            setWordFxParamKey(param?.paramKey ?? '');
                            setWordFxPeakRaw(param?.peakRaw ?? null);
                            commitWordDeviceThrow(dev, activeWordSpan);
                          }}
                        >
                          {dev.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {selectedFxDevice && selectedParamSpec && (
              <div className="lyrics-wfx-custom">
                <div className="lyrics-wfx-custom-row">
                  <select
                    className="lyrics-wfx-select"
                    aria-label="Word FX parameter"
                    value={selectedParamSpec.paramKey}
                    onChange={(e) => {
                      const nextKey = e.target.value;
                      setWordFxParamKey(nextKey);
                      const matched = selectedDeviceParams.find((p) => p.paramKey === nextKey);
                      if (matched) setWordFxPeakRaw(matched.peakRaw);
                    }}
                  >
                    {selectedDeviceParams.map((p) => (
                      <option key={p.paramKey} value={p.paramKey}>
                        {selectedFxDevice.name} · {p.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="toolbox-lyrics-mode-btn is-edit-pill"
                    onClick={() => {
                      commitWordDeviceThrow(selectedFxDevice, activeWordSpan, {
                        paramKey: selectedParamSpec.paramKey,
                        peakRaw: wordFxPeakRaw ?? selectedParamSpec.peakRaw,
                      });
                    }}
                  >
                    APPLY
                  </button>
                </div>
                <div className="lyrics-wfx-slider-row">
                  <span className="lyrics-wfx-label">PEAK</span>
                  <input
                    type="range"
                    className="lyrics-wfx-range"
                    aria-label="Word FX peak value"
                    min={selectedParamSpec.min}
                    max={selectedParamSpec.max}
                    step={Math.max(0.001, (selectedParamSpec.max - selectedParamSpec.min) / 100)}
                    value={Math.max(
                      selectedParamSpec.min,
                      Math.min(
                        selectedParamSpec.max,
                        wordFxPeakRaw ?? selectedParamSpec.peakRaw,
                      ),
                    )}
                    onChange={(e) => setWordFxPeakRaw(Number(e.target.value))}
                  />
                  <span className="lyrics-wfx-val">
                    {(wordFxPeakRaw ?? selectedParamSpec.peakRaw).toFixed(
                      selectedParamSpec.max - selectedParamSpec.min >= 20 ? 1 : 2,
                    )}
                  </span>
                </div>
              </div>
            )}

            <div className="lyrics-wfx-section">
              <div className="lyrics-wfx-section-head">
                <span className="lyrics-wfx-label">QUICK THROW</span>
                <div className="lyrics-wfx-ramps" role="group" aria-label="Envelope ramp time">
                  {WORD_FX_RAMP_MS.map((ms) => (
                    <button
                      key={ms}
                      type="button"
                      className={`lyrics-wfx-ramp-btn ${wordFxRampMs === ms ? 'active' : ''}`}
                      onClick={() => setWordFxRampMs(ms)}
                    >
                      {ms}ms
                    </button>
                  ))}
                </div>
              </div>
              <div className="lyrics-wfx-quick-row">
                {WORD_FX_QUICK_STOCK.map((item) => (
                  <button
                    key={item.kind}
                    type="button"
                    className="lyrics-wfx-pill"
                    onClick={() => handleQuickMountWordFx(item.kind, activeWordSpan)}
                  >
                    + {item.label}
                  </button>
                ))}
                {onOpenCreate && (
                  <button
                    type="button"
                    className="lyrics-wfx-pill is-accent"
                    onClick={() => {
                      selectWordForRepaint(
                        activeWordSpan,
                        duration || activeWordSpan.endSec + 1,
                        () => onOpenCreate(),
                      );
                      setWordFxOpen(false);
                    }}
                  >
                    <Sparkles size={10} />
                    <span>Repaint</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </Popover>

      <Languages
        isOpen={isLanguageModalOpen}
        onClose={() => setIsLanguageModalOpen(false)}
        value={vocalLanguage}
        onChange={(val) => setVocalLanguage(val || 'en')}
        languages={languages}
        allowAuto={false}
        guideOwner="editor"
        guideAnchor="editor.language-list"
      />
    </aside>
  );
};
