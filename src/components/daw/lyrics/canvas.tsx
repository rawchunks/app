import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Pencil, X } from 'lucide-react';
import { Languages } from '@/components/songs/languages';
import { Tooltip } from '@/components/ui/tooltip';
import {
  mapPlayheadTimeToSourceTime,
  mapSourceTimeToPlayheadTime,
} from '@/lib/audio/sculpt';
import { useDawStore } from '@/lib/daw/store';
import { STRUCTURED_TAGS, getTagDescription } from '@/lib/lyrics/tags';
import {
  buildDisplayAlignment,
  isLyricsAlignmentDirty,
  resolveEffectiveLyricsSculpt,
} from './align';
import { Highlight } from './highlight';
import { LyricsSync } from './sync';

const STRUCTURE_TAGS = STRUCTURED_TAGS.filter((tag) => tag.category === 'structure');

export interface CanvasProps {
  languages?: Array<{ id: string; label: string }>;
  onExtractLyrics?: () => void;
  onAlignLyrics?: (customLyrics?: string) => void;
  onClose?: () => void;
  mode?: 'dock' | 'overlay';
  autoEdit?: boolean;
}

export const Canvas: React.FC<CanvasProps> = ({
  languages,
  onExtractLyrics,
  onAlignLyrics,
  onClose,
  mode = 'dock',
  autoEdit = false,
}) => {
  const lyrics = useDawStore((s) => s.lyrics ?? '');
  const vocalLanguage = useDawStore((s) => s.vocalLanguage);
  const hasExistingLyrics = useDawStore((s) => s.hasExistingLyrics);
  const isTranscribingLyrics = useDawStore((s) => s.isTranscribingLyrics);
  const lyricsAlignment = useDawStore((s) => s.lyricsAlignment ?? null);
  const isAligningLyrics = useDawStore((s) => s.isAligningLyrics);
  const setLyrics = useDawStore((s) => s.setLyrics);
  const setVocalLanguage = useDawStore((s) => s.setVocalLanguage);
  const selection = useDawStore((s) => s.selection);
  const isPlaying = useDawStore((s) => s.isPlaying);

  const [isEditingLyricsCanvas, setIsEditingLyricsCanvas] = useState<boolean>(
    autoEdit || mode === 'overlay',
  );
  const [hasLocalLyricsEdit, setHasLocalLyricsEdit] = useState<boolean>(false);
  const [isLanguageModalOpen, setIsLanguageModalOpen] = useState<boolean>(false);
  const lyricsCanvasRef = useRef<HTMLTextAreaElement | null>(null);
  const dockRef = useRef<HTMLElement | null>(null);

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

  const hasAlignedLines = Boolean(displayAlignment && displayAlignment.lines.length > 0);
  const hasLyricsText = lyrics.trim().length > 0;

  const pendingEditTargetRef = useRef<{
    charStart: number;
    charEnd: number;
    textToEdit: string;
  } | null>(null);

  const applyEditFocusAndScroll = (
    el: HTMLTextAreaElement,
    target: { charStart: number; charEnd: number; textToEdit: string },
  ) => {
    const fullVal = el.value || target.textToEdit;
    const safeStart = Math.max(0, Math.min(fullVal.length, target.charStart));
    const safeEnd = Math.max(safeStart, Math.min(fullVal.length, target.charEnd));

    let caretPixelTop = 0;
    if (safeStart > 0 && typeof document !== 'undefined') {
      const mirror = document.createElement('div');
      mirror.className = 'toolbox-lyrics-measure-mirror';
      const style = window.getComputedStyle(el);
      mirror.style.width = `${el.clientWidth || 280}px`;
      mirror.style.font = style.font;
      mirror.style.fontFamily = style.fontFamily;
      mirror.style.fontSize = style.fontSize;
      mirror.style.fontWeight = style.fontWeight;
      mirror.style.lineHeight = style.lineHeight;
      mirror.style.letterSpacing = style.letterSpacing;
      mirror.style.padding = style.padding;

      const beforeNode = document.createTextNode(fullVal.slice(0, safeStart));
      const markerSpan = document.createElement('span');
      markerSpan.textContent =
        fullVal.slice(safeStart, Math.max(safeStart + 1, safeEnd)) || '\u200b';
      mirror.appendChild(beforeNode);
      mirror.appendChild(markerSpan);
      document.body.appendChild(mirror);
      caretPixelTop = markerSpan.offsetTop;
      document.body.removeChild(mirror);
    }

    el.focus({ preventScroll: true });
    el.setSelectionRange(safeStart, safeEnd);
    el.scrollTop =
      safeStart > 0
        ? Math.max(0, caretPixelTop - Math.round((el.clientHeight || 180) * 0.22))
        : 0;
  };

  useLayoutEffect(() => {
    if (!isEditingLyricsCanvas || !pendingEditTargetRef.current) return;
    const target = pendingEditTargetRef.current;
    const el = lyricsCanvasRef.current;
    if (el) {
      applyEditFocusAndScroll(el, target);
    }
    const rafId = requestAnimationFrame(() => {
      if (lyricsCanvasRef.current && pendingEditTargetRef.current) {
        applyEditFocusAndScroll(lyricsCanvasRef.current, pendingEditTargetRef.current);
      }
    });
    const timerId = setTimeout(() => {
      if (lyricsCanvasRef.current && pendingEditTargetRef.current) {
        applyEditFocusAndScroll(lyricsCanvasRef.current, pendingEditTargetRef.current);
        if (lyricsCanvasRef.current.value === pendingEditTargetRef.current.textToEdit) {
          pendingEditTargetRef.current = null;
        }
      }
    }, 45);
    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(timerId);
    };
  }, [isEditingLyricsCanvas, lyrics]);

  const startEditingLyrics = (preferredLineIdx?: number) => {
    const activeAlign = displayAlignment;
    let textToEdit = lyrics;
    if (activeAlign && activeAlign.lines.length > 0) {
      const canonical = activeAlign.lines.map((l) => l.text).join('\n');
      if (canonical && canonical !== lyrics) {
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
      } else {
        let bestIdx = 0;
        let bestDist = Infinity;
        alignLines.forEach((l, idx) => {
          if (l.start !== null) {
            const dist = Math.abs(l.start - selStart);
            if (dist < bestDist) {
              bestDist = dist;
              bestIdx = idx;
            }
          }
        });
        targetStartIdx = bestIdx;
        targetEndIdx = bestIdx;
      }
    } else if (alignLines.length > 0) {
      const ph = mapPlayheadTimeToSourceTime(
        storeState.playhead,
        clipStart,
        clipDuration,
        activeSculpt,
      );
      if (ph > 0) {
        const activeIdx = alignLines.findIndex(
          (l) =>
            !l.isTag &&
            l.start !== null &&
            l.end !== null &&
            ph >= l.start &&
            ph <= l.end + 0.2,
        );
        if (activeIdx >= 0) {
          targetStartIdx = activeIdx;
          targetEndIdx = activeIdx;
        }
      }
    }

    const rawTextLines = textToEdit.split('\n');
    let charStart = 0;
    let charEnd = 0;

    if (rawTextLines.length > 0) {
      const clampedStart = Math.max(0, Math.min(rawTextLines.length - 1, targetStartIdx));
      const clampedEnd = Math.max(clampedStart, Math.min(rawTextLines.length - 1, targetEndIdx));
      for (let i = 0; i < clampedStart; i++) {
        charStart += rawTextLines[i].length + 1;
      }
      charEnd = charStart;
      for (let i = clampedStart; i <= clampedEnd; i++) {
        charEnd += rawTextLines[i].length + (i < clampedEnd ? 1 : 0);
      }
    }

    pendingEditTargetRef.current = { charStart, charEnd, textToEdit };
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
    if (shouldAlign && onAlignLyrics && lyrics.trim().length > 0) {
      onAlignLyrics(lyrics);
    }
  };

  const isShowingLyricsEditor = isEditingLyricsCanvas || !displayAlignment;

  useEffect(() => {
    if (mode !== 'overlay' && lyricsAlignment?.lines?.length) {
      setIsEditingLyricsCanvas(false);
    }
  }, [lyricsAlignment, mode]);

  const prevIsPlayingRef = useRef(isPlaying);
  useEffect(() => {
    const startedPlaying = !prevIsPlayingRef.current && isPlaying;
    prevIsPlayingRef.current = isPlaying;
    if (startedPlaying && displayAlignment && mode !== 'overlay') {
      setIsEditingLyricsCanvas(false);
    }
  }, [isPlaying, displayAlignment, mode]);

  const prevSelectionRef = useRef<{ start: number; end: number } | null>(selection);
  useEffect(() => {
    const prev = prevSelectionRef.current;
    const selectionChanged =
      prev?.start !== selection?.start || prev?.end !== selection?.end;
    prevSelectionRef.current = selection;
    if (selectionChanged && selection && displayAlignment && mode !== 'overlay') {
      setIsEditingLyricsCanvas(false);
    }
  }, [selection, displayAlignment, mode]);

  const insertSectionTag = (tag: string) => {
    const el = lyricsCanvasRef.current;
    const isFocused = typeof document !== 'undefined' && document.activeElement === el;
    setHasLocalLyricsEdit(true);
    if (!isEditingLyricsCanvas) {
      setIsEditingLyricsCanvas(true);
    }
    if (el && isFocused) {
      const start = el.selectionStart ?? lyrics.length;
      const end = el.selectionEnd ?? lyrics.length;
      const before = lyrics.slice(0, start);
      const after = lyrics.slice(end);
      const prefix = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
      const suffix = after.startsWith('\n') ? '' : '\n';
      const next = `${before}${prefix}${tag}${suffix}${after}`;
      const cursor = before.length + prefix.length + tag.length + suffix.length;
      setLyrics(next);
      setTimeout(() => {
        el.focus({ preventScroll: true });
        el.setSelectionRange(cursor, cursor);
      }, 0);
      return;
    }

    const activeAlign = displayAlignment;
    const baseText =
      activeAlign && activeAlign.lines.length > 0
        ? activeAlign.lines.map((l) => l.text).join('\n')
        : lyrics;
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
      const beforeLines = rawLines.slice(0, insertLineIdx);
      const afterLines = rawLines.slice(insertLineIdx);
      const beforeStr = beforeLines.length > 0 ? `${beforeLines.join('\n')}\n` : '';
      const next = `${beforeStr}${tag}\n${afterLines.join('\n')}`;
      const cursor = beforeStr.length + tag.length + 1;
      pendingEditTargetRef.current = { charStart: cursor, charEnd: cursor, textToEdit: next };
      setLyrics(next);
    } else {
      const prefix = baseText.trim().length > 0 ? `${baseText.trimEnd()}\n` : '';
      const next = `${prefix}${tag}\n`;
      pendingEditTargetRef.current = {
        charStart: next.length,
        charEnd: next.length,
        textToEdit: next,
      };
      setLyrics(next);
    }
  };

  const handleDockResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.preventDefault();
    const target = e.currentTarget;
    try {
      target.setPointerCapture(e.pointerId);
    } catch { /* ignore capture error */ }
    const startX = e.clientX;
    const startW = dockRef.current?.offsetWidth || 190;

    const onMove = (moveEv: PointerEvent) => {
      if (!dockRef.current) return;
      const deltaX = startX - moveEv.clientX;
      const nextW = Math.max(148, Math.min(280, startW + deltaX));
      dockRef.current.style.setProperty('--canvas-dock-w', `${nextW}px`);
    };

    const onUp = (upEv: PointerEvent) => {
      try {
        if (target.hasPointerCapture(upEv.pointerId)) {
          target.releasePointerCapture(upEv.pointerId);
        }
      } catch { /* ignore release error */ }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  return (
    <aside
      ref={dockRef}
      data-guide="board.lyrics-document"
      tabIndex={-1}
      className={`toolbox-lyrics-sidepanel ${mode === 'overlay' ? 'is-overlay-mode' : 'board-canvas-dock'}`}
      aria-label="Lyrics Canvas"
    >
      {mode === 'dock' && (
        <Tooltip
          title="Drag horizontally to resize Lyrics Canvas width"
          className="canvas-resizer-wrap"
        >
          <div className="canvas-dock-resizer" onPointerDown={handleDockResizeDown} />
        </Tooltip>
      )}
      <div className="toolbox-lyrics-sidepanel-header">
        <div className="toolbox-lyrics-sidepanel-title-wrap">
          <span className="toolbox-lyrics-sidepanel-title">
            {mode === 'overlay' ? 'LYRICS & STRUCTURE' : 'LYRICS'}
          </span>
        </div>
        <div className="toolbox-lyrics-sidepanel-actions">
          {mode === 'overlay' ? (
            <>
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
                    if (onClose) onClose();
                  }}
                  aria-label="Done editing"
                >
                  <Check size={12} />
                  <span>DONE</span>
                </button>
              </Tooltip>
            </>
          ) : (
            <>
              <Tooltip title="Select vocal language">
                <button
                  type="button"
                  className="toolbox-lyrics-lang-pill"
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsLanguageModalOpen(true);
                  }}
                  aria-label="Select vocal language"
                >
                  {(vocalLanguage || 'en').toUpperCase()}
                </button>
              </Tooltip>
              <LyricsSync
                isTranscribing={isTranscribingLyrics}
                isAligning={isAligningLyrics}
                hasAlignedLines={hasAlignedLines}
                hasLyricsText={hasLyricsText}
                isDirty={isLyricsDirty}
                onExtract={onExtractLyrics}
                onAlign={onAlignLyrics}
                lyrics={lyrics}
                compact
              />
              {displayAlignment && (
                <Tooltip
                  title={
                    isShowingLyricsEditor ? 'Switch to synced timeline view' : 'Edit lyrics text'
                  }
                >
                  <button
                    type="button"
                    className={`toolbox-lyrics-mode-btn is-icon-btn ${isShowingLyricsEditor ? 'active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (isShowingLyricsEditor) {
                        finishEditingLyrics();
                      } else {
                        startEditingLyrics();
                      }
                    }}
                    aria-label={isShowingLyricsEditor ? 'Done editing' : 'Edit lyrics'}
                  >
                    {isShowingLyricsEditor ? <Check size={13} /> : <Pencil size={12} />}
                  </button>
                </Tooltip>
              )}
              {onClose && (
                <Tooltip title="Close Canvas">
                  <button
                    type="button"
                    className="toolbox-lyrics-close-btn"
                    onClick={onClose}
                    aria-label="Close Canvas"
                  >
                    <X size={12} />
                  </button>
                </Tooltip>
              )}
            </>
          )}
        </div>
      </div>

      <div className="toolbox-lyrics-tags-bar">
        {STRUCTURE_TAGS.map((tag) => (
          <Tooltip key={tag.token} title={tag.token} description={getTagDescription(tag.token)}>
            <button
              type="button"
              className="toolbox-lyrics-tag-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertSectionTag(tag.token)}
            >
              +{tag.token}
            </button>
          </Tooltip>
        ))}
      </div>

      {!isShowingLyricsEditor && displayAlignment ? (
        <Highlight
          alignment={displayAlignment}
          selection={selection}
          onStartEdit={(lineIdx) => startEditingLyrics(lineIdx)}
        />
      ) : (
        <textarea
          ref={lyricsCanvasRef}
          className="toolbox-lyrics-canvas"
          placeholder={
            isTranscribingLyrics
              ? 'Extracting lyrics from the vocals — you can keep writing while it works...'
              : hasExistingLyrics
                ? 'Edit lyrics...'
                : 'Write lyrics or add section tags above...'
          }
          value={lyrics}
          onFocus={() => setIsEditingLyricsCanvas(true)}
          onChange={(e) => {
            setIsEditingLyricsCanvas(true);
            setHasLocalLyricsEdit(true);
            setLyrics(e.target.value);
          }}
        />
      )}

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
