import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Pencil, Sparkles, X } from 'lucide-react';
import { Languages } from '@/components/songs/languages';
import { Tooltip } from '@/components/ui/tooltip';
import {
  mapPlayheadTimeToSourceTime,
  mapSourceTimeToPlayheadTime,
} from '@/lib/audio/sculpt';
import { useDawStore } from '@/lib/daw/store';
import { clock } from '@/lib/format';
import { getTagDescription } from '@/lib/lyrics/tags';
import {
  buildDisplayAlignment,
  isLyricsAlignmentDirty,
  resolveEffectiveLyricsSculpt,
} from './align';
import { Highlight, type LyricsPagerMeta } from './highlight';
import { LyricsSync } from './sync';

const PRIMARY_STRUCTURE_TAGS = ['[Verse]', '[Chorus]', '[Bridge]', '[Outro]'] as const;

export interface CanvasProps {
  languages?: Array<{ id: string; label: string }>;
  onExtractLyrics?: () => void;
  onAlignLyrics?: (customLyrics?: string) => void;
  onClose?: () => void;
  mode?: 'panel' | 'dock' | 'overlay';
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
  mode = 'panel',
  autoEdit = false,
  onToggleLoop,
  onOpenCreate,
  onPagerMeta,
  languageModalOpen,
  onLanguageModalOpenChange,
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
  const duration = useDawStore((s) => s.duration);

  const [isEditingLyricsCanvas, setIsEditingLyricsCanvas] = useState<boolean>(
    autoEdit || mode === 'overlay',
  );
  const [followPlayhead, setFollowPlayhead] = useState<boolean>(true);
  const [hasLocalLyricsEdit, setHasLocalLyricsEdit] = useState<boolean>(false);
  const [localLanguageModalOpen, setLocalLanguageModalOpen] = useState<boolean>(false);
  const lyricsCanvasRef = useRef<HTMLTextAreaElement | null>(null);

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

  const hasAlignedLines = Boolean(displayAlignment && displayAlignment.lines.length > 0);
  const hasLyricsText = lyrics.trim().length > 0;

  const pendingEditTargetRef = useRef<{
    charStart: number;
    charEnd: number;
    textToEdit: string;
  } | null>(null);

  const applyEditFocus = (
    el: HTMLTextAreaElement,
    target: { charStart: number; charEnd: number; textToEdit: string },
  ) => {
    const fullVal = el.value || target.textToEdit;
    const safeStart = Math.max(0, Math.min(fullVal.length, target.charStart));
    const safeEnd = Math.max(safeStart, Math.min(fullVal.length, target.charEnd));
    el.focus({ preventScroll: true });
    el.setSelectionRange(safeStart, safeEnd);
  };

  useLayoutEffect(() => {
    if (!isEditingLyricsCanvas || !pendingEditTargetRef.current) return;
    const target = pendingEditTargetRef.current;
    const el = lyricsCanvasRef.current;
    if (el) applyEditFocus(el, target);
    const rafId = requestAnimationFrame(() => {
      if (lyricsCanvasRef.current && pendingEditTargetRef.current) {
        applyEditFocus(lyricsCanvasRef.current, pendingEditTargetRef.current);
        pendingEditTargetRef.current = null;
      }
    });
    return () => cancelAnimationFrame(rafId);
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
    if (isShowingLyricsEditor) {
      onPagerMeta?.(null);
    }
  }, [isShowingLyricsEditor, onPagerMeta]);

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
      setFollowPlayhead(true);
    }
  }, [isPlaying, displayAlignment, mode]);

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

  return (
    <aside
      data-guide="board.lyrics-document"
      tabIndex={-1}
      className={`toolbox-lyrics-sidepanel ${
        mode === 'overlay'
          ? 'is-overlay-mode'
          : mode === 'panel'
            ? 'is-panel-mode'
            : 'board-canvas-dock'
      }`}
      aria-label="Lyrics Canvas"
    >
      {mode !== 'panel' && (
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
                      onClose?.();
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
                  pill
                />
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
      )}

      <div className="lyrics-toolbar">
        <div className="lyrics-toolbar-tags">
          {PRIMARY_STRUCTURE_TAGS.map((token) => (
            <Tooltip key={token} title={token} description={getTagDescription(token)}>
              <button
                type="button"
                className="toolbox-lyrics-tag-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertSectionTag(token)}
              >
                +{token}
              </button>
            </Tooltip>
          ))}
        </div>
        <button
          type="button"
          className={`lyrics-follow-btn ${followPlayhead ? 'is-on' : ''}`}
          onClick={() => setFollowPlayhead((prev) => !prev)}
          aria-pressed={followPlayhead}
        >
          FOLLOW PLAYHEAD
        </button>
      </div>

      {!isShowingLyricsEditor && displayAlignment ? (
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
      ) : (
        <div className="toolbox-lyrics-editor-wrap">
          <textarea
            ref={lyricsCanvasRef}
            className="toolbox-lyrics-canvas"
            rows={4}
            placeholder={
              isTranscribingLyrics
                ? 'Extracting lyrics from vocals...'
                : hasExistingLyrics
                  ? 'Edit lyrics...'
                  : 'Write lyrics or tap +[Verse] / +[Chorus] above...'
            }
            value={lyrics}
            onFocus={() => setIsEditingLyricsCanvas(true)}
            onChange={(e) => {
              setIsEditingLyricsCanvas(true);
              setHasLocalLyricsEdit(true);
              setLyrics(e.target.value);
            }}
          />
          <div className="toolbox-lyrics-sidepanel-footer">
            {displayAlignment ? (
              <button
                type="button"
                className="toolbox-lyrics-mode-btn is-edit-pill active"
                onClick={finishEditingLyrics}
              >
                <Check size={11} />
                <span>DONE</span>
              </button>
            ) : onExtractLyrics && !hasLyricsText ? (
              <button
                type="button"
                className="toolbox-lyrics-mode-btn is-edit-pill"
                disabled={isTranscribingLyrics}
                onClick={onExtractLyrics}
              >
                <Sparkles size={11} />
                <span>{isTranscribingLyrics ? 'EXTRACTING...' : 'EXTRACT VOCALS'}</span>
              </button>
            ) : onAlignLyrics && hasLyricsText ? (
              <button
                type="button"
                className="toolbox-lyrics-mode-btn is-edit-pill"
                disabled={isAligningLyrics}
                onClick={() => onAlignLyrics(lyrics)}
              >
                <Check size={11} />
                <span>{isAligningLyrics ? 'SYNCING...' : 'SYNC TIMELINE'}</span>
              </button>
            ) : (
              <span className="lyrics-editor-hint">PLAIN TEXT</span>
            )}
            <span className="toolbox-lyrics-footer-time">
              {duration > 0 ? clock(duration) : '0:00.0'}
            </span>
          </div>
        </div>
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
