import { useGuideOwner, prepareViews, draftCanLeave } from '../components/guide/owners';
import { api, watch } from '@/lib/api';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { toast } from 'sonner';
import { Glitch } from '../components/glitch';
import { Button } from '../components/button';
import { Badge } from '../components/badge';
import { Modal } from '../components/modal';
import { Scope, Song, Task } from '../lib/schema';
import { useDawStore, isMasterLocallyModified, TrackType, type Take, type LyricsAlignment } from '../lib/daw/store';
import { collapseWhitespace, fetchEditorLyrics, syncEditorLyrics } from '../lib/lyrics';
import { dawEngine } from '../lib/daw/engine';
import { useOptions } from '../hooks/use-options';
import { useCheck } from '../hooks/use-check';
import { useSelectedUserAddress } from '../hooks/use-address';
import { openGate } from '@/lib/gate';
import { AccountChip } from '../components/account';
import { Session, useSession } from '../components/session';
import { Board } from '../components/daw/board';
import { Toolbox, ManualToolTab } from '../components/daw/toolbox';
import { Studio } from '../components/daw/studio';
import { Tooltip } from '../components/daw/tooltip';
import { Report } from '../components/songs/check';
import { ArrowLeft, Play, Pause, Square, SkipBack, Repeat, Keyboard } from 'lucide-react';
import {
  dispatchDawShortcut,
  getDawShortcutGroups,
  shortcutLabel,
} from '../lib/daw/shortcuts';
import { source, sourceInterval, interval, isLayerTake, layerTrackName, isFullSongRemixTake, taskLabel } from '../lib/daw/takes';
import { readProject, writeProject, writeWipCache } from '../lib/cache';
import { useQueryClient } from '@tanstack/react-query';

export interface Props {
  song: Song;
  onBack: () => void;
  className?: string;
}

const fmtHeaderTime = (sec: number) => {
  if (!Number.isFinite(sec) || sec < 0) return '0:00.0';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.floor((sec % 1) * 10);
  return `${m}:${s < 10 ? '0' : ''}${s}.${ms}`;
};

const EditorTransportDeck: React.FC<{
  fallbackDuration?: number;
  onTogglePlay: () => void;
  onStop: () => void;
  onReturnToZero: () => void;
  onToggleLoop: () => void;
}> = ({ fallbackDuration = 0, onTogglePlay, onStop, onReturnToZero, onToggleLoop }) => {
  const playhead = useDawStore((s) => s.playhead);
  const duration = useDawStore((s) => s.duration);
  const tracks = useDawStore((s) => s.tracks);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const loop = useDawStore((s) => s.loop);
  const selection = useDawStore((s) => s.selection);
  const baseTotal = duration > 0 ? duration : fallbackDuration;
  const total = Math.max(
    baseTotal,
    ...tracks.flatMap((t) => t.clips.map((c) => c.startTime + c.duration)),
  );

  return (
    <div className={`editor-transport-deck ${isPlaying ? 'is-playing' : ''}`} role="group" aria-label="Master Transport">
      <div className="editor-transport-controls">
        <Tooltip title="Back to Start" description="Jump to the start of the arrangement" shortcut="0">
          <button
            type="button"
            className="editor-transport-btn editor-transport-rtz-btn"
            onClick={onReturnToZero}
            aria-label="Back to start"
          >
            <SkipBack size={12} />
          </button>
        </Tooltip>

        <Tooltip
          title={isPlaying ? 'Pause' : 'Play'}
          description={isPlaying ? 'Pause master playback' : 'Start master playback'}
          shortcut="Space"
        >
          <button
            type="button"
            data-guide="editor.playback" className={`editor-transport-play-btn ${isPlaying ? 'active' : ''}`}
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <Pause size={13} /> : <Play size={13} className="play-icon-nudge" />}
            <span className="editor-transport-play-label">{isPlaying ? 'PAUSE' : 'PLAY'}</span>
          </button>
        </Tooltip>

        <Tooltip title="Stop" description="Stop playback and jump to the start">
          <button
            type="button"
            className="editor-transport-btn editor-transport-stop-btn"
            onClick={onStop}
            aria-label="Stop"
          >
            <Square size={11} />
          </button>
        </Tooltip>

        <Tooltip
          title="Loop"
          description={selection ? 'Loop active timeline region (A-B)' : 'Loop full arrangement'}
          shortcut="L"
        >
          <button
            type="button"
            className={`editor-transport-btn ${loop ? 'active' : ''}`}
            onClick={onToggleLoop}
            aria-label="Toggle Loop"
          >
            <Repeat size={12} />
          </button>
        </Tooltip>
      </div>

      <div className={`editor-header-time ${isPlaying ? 'playing' : ''}`} aria-label="Playback time">
        <span className="editor-header-time-current">{fmtHeaderTime(playhead)}</span>
        <span className="editor-header-time-sep">/</span>
        <span className="editor-header-time-total">{fmtHeaderTime(total)}</span>
      </div>
    </div>
  );
};

const BPM_PRESETS: Array<{ bpm: number; label: string }> = [
  { bpm: 80, label: 'LO-FI' },
  { bpm: 95, label: 'HIP-HOP' },
  { bpm: 110, label: 'GROOVE' },
  { bpm: 120, label: 'HOUSE' },
  { bpm: 128, label: 'TECHNO' },
  { bpm: 140, label: 'TRAP / D&B' },
  { bpm: 160, label: 'JUNGLE' },
];

const EditorBpmControl: React.FC<{
  bpm: number;
  min?: number;
  max?: number;
  onChange: (nextBpm: number) => void;
}> = ({ bpm, min = 40, max = 240, onChange }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [draft, setDraft] = useState(String(bpm));
  const tapTimesRef = useRef<number[]>([]);

  useEffect(() => {
    setDraft(String(bpm));
  }, [bpm]);

  const openRef = useRef(isOpen); openRef.current = isOpen;
  useGuideOwner({ id: 'editor', scope: 'tempo', handles: step => step.id === 'R1', prepare: () => ({ ...prepareViews({ isOpen }, () => ({ isOpen: openRef.current }), { isOpen: setIsOpen }, { isOpen: true }), focus: 'input' }) });

  const commitBpm = (val: number) => {
    const clamped = Math.max(min, Math.min(max, Math.round(val)));
    setDraft(String(clamped));
    onChange(clamped);
  };

  const handleTapTempo = () => {
    const now = performance.now();
    const taps = tapTimesRef.current.filter((t) => now - t < 2500);
    taps.push(now);
    tapTimesRef.current = taps;
    if (taps.length >= 2) {
      let sum = 0;
      for (let i = 1; i < taps.length; i++) {
        sum += taps[i] - taps[i - 1];
      }
      const avgMs = sum / (taps.length - 1);
      if (avgMs > 0) {
        commitBpm(60000 / avgMs);
      }
    }
  };

  return (
    <>
      <Tooltip title="Project Tempo (BPM)" description="Click to open Tempo & BPM Studio Modal">
        <button
          type="button"
          className="editor-bpm-trigger daw-badge"
          onClick={() => setIsOpen(true)}
          aria-label={`Project Tempo ${bpm} BPM — Click to edit`}
        >
          <span className="editor-bpm-trigger-val">{bpm}</span>
          <span className="editor-bpm-trigger-unit">BPM</span>
        </button>
      </Tooltip>

      <Modal
        guideOwner="tempo" guideAnchor="editor.tempo-dialog" isOpen={isOpen}
        onClose={() => setIsOpen(false)}
        title="TEMPO // BPM CONTROLLER"
        size="sm"
      >
        <div className="editor-bpm-modal">
          <div className="editor-bpm-modal-top">
            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-nudge"
              onClick={() => commitBpm(bpm - 5)}
              aria-label="Decrease BPM by 5"
            >
              −5
            </button>
            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-nudge"
              onClick={() => commitBpm(bpm - 1)}
              aria-label="Decrease BPM by 1"
            >
              −1
            </button>

            <div className="editor-bpm-typer-wrap">
              <input
                type="number"
                min={min}
                max={max}
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v) && v >= min && v <= max) {
                    onChange(v);
                  }
                }}
                onBlur={() => {
                  const v = parseInt(draft, 10);
                  if (!isNaN(v)) commitBpm(v);
                  else setDraft(String(bpm));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const v = parseInt(draft, 10);
                    if (!isNaN(v)) commitBpm(v);
                    setIsOpen(false);
                  }
                }}
                className="editor-bpm-typer-input"
                aria-label="Direct BPM value"
              />
              <span className="editor-bpm-typer-unit">BPM</span>
            </div>

            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-nudge"
              onClick={() => commitBpm(bpm + 1)}
              aria-label="Increase BPM by 1"
            >
              +1
            </button>
            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-nudge"
              onClick={() => commitBpm(bpm + 5)}
              aria-label="Increase BPM by 5"
            >
              +5
            </button>
          </div>

          <div className="editor-bpm-slider-row">
            <span className="daw-field-label">{min}</span>
            <input
              type="range"
              min={min}
              max={max}
              step={1}
              value={bpm}
              onChange={(e) => commitBpm(parseInt(e.target.value, 10))}
              className="editor-bpm-range"
              aria-label="BPM Tempo Slider"
            />
            <span className="daw-field-label">{max}</span>
          </div>

          <div className="editor-bpm-presets-grid">
            {BPM_PRESETS.map((preset) => (
              <button
                key={preset.bpm}
                type="button"
                className={`daw-ctrl-btn editor-bpm-preset-btn ${bpm === preset.bpm ? 'active' : ''}`}
                onClick={() => commitBpm(preset.bpm)}
              >
                <span className="editor-bpm-preset-num">{preset.bpm}</span>
                <span className="editor-bpm-preset-tag">{preset.label}</span>
              </button>
            ))}
          </div>

          <div className="editor-bpm-modal-footer">
            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-tap-btn"
              onClick={handleTapTempo}
            >
              TAP TEMPO
            </button>
            <Button size="sm" variant="primary" onClick={() => setIsOpen(false)}>
              DONE
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
};

export const Editor: React.FC<Props> = ({ song, onBack, className = '' }) => {
  const tracks = useDawStore((s) => s.tracks);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const duration = useDawStore((s) => s.duration);
  const bpm = useDawStore((s) => s.bpm);
  const bpmSource = useDawStore((s) => s.bpmSource);
  const loop = useDawStore((s) => s.loop);
  const selection = useDawStore((s) => s.selection);
  const legoContextTrackIds = useDawStore((s) => s.legoContextTrackIds);
  const takes = useDawStore((s) => s.takes);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const initProject = useDawStore((s) => s.initProject);
  const setPlaying = useDawStore((s) => s.setPlaying);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setBpm = useDawStore((s) => s.setBpm);
  const setLoop = useDawStore((s) => s.setLoop);
  const setSelection = useDawStore((s) => s.setSelection);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const addTrack = useDawStore((s) => s.addTrack);
  const openSynthModal = useDawStore((s) => s.openSynthModal);
  const setTakes = useDawStore((s) => s.setTakes);
  const setCommits = useDawStore((s) => s.setCommits);
  const syncStems = useDawStore((s) => s.syncStems);
  const restoreSession = useDawStore((s) => s.restoreSession);

  // Connected wallet address
  const { userAddress, readAddress } = useSelectedUserAddress();
  const { refreshSession, refreshCredits } = useSession();
  const effectiveAddress = userAddress;
  const addressRef = useRef(effectiveAddress);
  addressRef.current = effectiveAddress;
  const queryClient = useQueryClient();

  // Active Manual Tool View (Supports deep-linking via ?tab=mixer, etc.)
  const [activeTool, setActiveTool] = useState<ManualToolTab>(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search).get('tab');
      if (p && ['mixer', 'keys', 'drums', 'strudel', 'dsp', 'sample', 'history'].includes(p)) {
        return p as ManualToolTab;
      }
    }
    return 'mixer';
  });

  // Mobile Focus: simultaneous mission-control focus hint ('toolbox' = board + tools, 'studio' = AI operations)
  const [mobileFocus, setMobileFocus] = useState<'toolbox' | 'studio'>(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search).get('tab');
      if (p === 'studio') return 'studio';
    }
    return 'toolbox';
  });

  // Keyboard Shortcuts & Originality Check Modals
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [isCheckModalOpen, setIsCheckModalOpen] = useState(false);
  const [isRenderingCheckAudio, setIsRenderingCheckAudio] = useState(false);
  const checkState = useCheck(song.id, true, song.creator);
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const prevSongUrlRef = useRef<string>(song.url);

  useEffect(() => {
    if (prevSongUrlRef.current && prevSongUrlRef.current !== song.url) {
      void queryClient.invalidateQueries({ queryKey: ['check', song.id] });
    }
    prevSongUrlRef.current = song.url;
  }, [song.id, song.url, queryClient]);

  const applyPendingSelection = useCallback(
    (clearAfter = false) => {
      const target = pendingSelectionRef.current;
      if (!target) return;
      const st = useDawStore.getState();
      const totalDur = st.duration > 0 ? st.duration : song.duration || 60;
      const clampedStart = Math.max(0, Math.min(totalDur, target.start));
      const clampedEnd = Math.max(clampedStart + 0.1, Math.min(totalDur, target.end));
      setSelection({
        start: Number(clampedStart.toFixed(3)),
        end: Number(clampedEnd.toFixed(3)),
      });
      dawEngine.seek(clampedStart);
      setPlayhead(clampedStart, true);
      if (clearAfter) {
        pendingSelectionRef.current = null;
      }
    },
    [song.duration, setSelection, setPlayhead],
  );

  // Store-backed Undo / Redo & Segment Clipboard (engine-synchronized)
  const canUndo = useDawStore((s) => s.past.length > 0);
  const canRedo = useDawStore((s) => s.future.length > 0);
  const storeUndo = useDawStore((s) => s.undo);
  const storeRedo = useDawStore((s) => s.redo);
  const storeCarveSelection = useDawStore((s) => s.carveSelection);
  const storeCopySelection = useDawStore((s) => s.copySelection);
  const storeCutSelection = useDawStore((s) => s.cutSelection);
  const storePasteClipboard = useDawStore((s) => s.pasteClipboard);

  const handleUndo = useCallback(() => {
    if (storeUndo()) {
      toast.message('Undone');
    }
  }, [storeUndo]);

  const handleRedo = useCallback(() => {
    if (storeRedo()) {
      toast.message('Redone');
    }
  }, [storeRedo]);

  const handleCutSegment = useCallback(() => {
    const sel = useDawStore.getState().selection;
    if (!sel || sel.end <= sel.start + 0.01) {
      toast.info('Select a timeline segment first');
      return;
    }
    if (storeCutSelection()) {
      toast.success(`Cut ${(sel.end - sel.start).toFixed(1)}s segment`);
    }
  }, [storeCutSelection]);

  const handleCopySegment = useCallback(() => {
    const sel = useDawStore.getState().selection;
    if (!sel || sel.end <= sel.start + 0.01) {
      toast.info('Select a timeline segment first');
      return;
    }
    if (storeCopySelection()) {
      toast.success(`Copied ${(sel.end - sel.start).toFixed(1)}s segment`);
    }
  }, [storeCopySelection]);

  const handlePasteSegment = useCallback(
    (overlay = true) => {
      const clip = useDawStore.getState().clipboard;
      if (!clip) {
        toast.info('Clipboard is empty');
        return;
      }
      if (storePasteClipboard(undefined, undefined, overlay)) {
        toast.success(`Pasted ${clip.duration.toFixed(1)}s layer`);
      }
    },
    [storePasteClipboard],
  );

  const handleDeleteSegment = useCallback(() => {
    const sel = useDawStore.getState().selection;
    if (!sel || sel.end <= sel.start + 0.01) {
      toast.info('Select a timeline segment first');
      return;
    }
    if (storeCarveSelection()) {
      toast.success(`Deleted ${(sel.end - sel.start).toFixed(1)}s segment`);
    }
  }, [storeCarveSelection]);

  // AI Generation & Studio Parameters
  const [task, setTask] = useState<Task>('edit');
  const [selectedQuality, setSelectedQuality] = useState<string>('');
  const userSelectedQualityRef = useRef(false);
  const [prompts, setPrompts] = useState<Partial<Record<Task, string>>>({});
  const prompt = prompts[task] ?? '';
  const setPrompt = useCallback(
    (value: string) => setPrompts((prev) => ({ ...prev, [task]: value })),
    [task],
  );
  const [lyrics, setLyrics] = useState<string>('');
  const [vocalLanguage, setVocalLanguage] = useState<string>('');
  const [hasExistingLyrics, setHasExistingLyrics] = useState<boolean>(false);
  const [isTranscribingLyrics, setIsTranscribingLyrics] = useState<boolean>(false);
  const [lyricsAlignment, setLyricsAlignment] = useState<LyricsAlignment | null>(null);
  const [isAligningLyrics, setIsAligningLyrics] = useState<boolean>(false);
  const [stemType, setStemType] = useState<string>('vocals');
  const [remixStrength, setRemixStrength] = useState<number>(0.65);
  const [remixMode, setRemixMode] = useState<'style' | 'preserve'>('style');
  const [editMode, setEditMode] = useState<'conservative' | 'balanced' | 'aggressive'>('balanced');
  const [editStrength, setEditStrength] = useState<number>(0.5);
  const [instrument, setInstrument] = useState('guitar');
  const [targetDuration, setTargetDuration] = useState<number>(duration > 0 ? Math.ceil(duration) + 30 : 60);

  const options = useOptions();
  const editing = options.data?.editing;
  const [parameters, setParameters] = useState<Record<string, string | number | string[]>>({});
  useEffect(() => {
    const action = editing?.tasks.find(action => action.id === task);
    if (action?.modes.length && (!userSelectedQualityRef.current || !action.modes.includes(selectedQuality))) {
      setSelectedQuality(action.modes[0]);
    }
  }, [editing, task, selectedQuality]);
  useEffect(() => {
    if (duration > 0) {
      const maxDur = editing?.duration.max ?? 300;
      setTargetDuration(prev => (prev <= duration ? Math.min(maxDur, Math.ceil(duration) + 30) : Math.min(maxDur, Math.round(prev))));
    }
  }, [duration, editing?.duration.max]);

  // Commit Modal
  const [isCommitModalOpen, setIsCommitModalOpen] = useState<boolean>(false);
  const [commitMessage, setCommitMessage] = useState<string>('');

  const guideView = { mobileFocus, activeTool, task, selectedQuality, isCommitModalOpen };
  const guideViewRef = useRef(guideView); guideViewRef.current = guideView;
  useGuideOwner({
    id: 'editor', scope: song.id, handles: step => step.id.startsWith('E') || step.id.startsWith('I') || step.id.startsWith('T') || step.id.startsWith('R') || step.id.startsWith('H') || ['keys', 'drums', 'code', 'sample', 'fx', 'mixer'].includes(step.owner),
    prepare: ({ step, bind }) => {
      const patch: Partial<typeof guideView> = {};
      const effectsStep = /^X[1-5]$/.test(step.id);
      const entryView = effectsStep ? {
        ...guideView,
        activeTool: bind('effects-entry-tool', activeTool) as ManualToolTab,
        mobileFocus: bind('effects-entry-panel', mobileFocus) as typeof mobileFocus,
      } : guideView;
      patch.mobileFocus = step.owner === 'ai' || step.id === 'E4' ? 'studio' : 'toolbox';
      const tool = ({ keys: 'keys', drums: 'drums', code: 'strudel', sample: 'sample', fx: 'dsp', mixer: 'mixer' } as const)[step.owner as 'keys'];
      if (tool) patch.activeTool = tool;
      if (step.id === 'X5' && !document.querySelector('[data-guide="fx.module.sculpt"].active-module')) patch.activeTool = 'mixer';
      if (step.id === 'T3' || step.id === 'H3') patch.activeTool = 'history';
      const operation = ({ I3: 'edit', I4: 'lego', I5: 'extend', I6: 'complete', I7: 'remix', I8: 'extract' } as const)[step.id as 'I3'];
      if (operation && !(step.id === 'I3' && !selection)) {
        patch.task = operation;
        const modes = editing?.tasks.find(action => action.id === operation)?.modes;
        if (modes?.length && !modes.includes(selectedQuality)) patch.selectedQuality = modes[0];
      }
      if (step.id === 'H2') patch.isCommitModalOpen = true;
      const result = prepareViews(guideView, () => guideViewRef.current, { mobileFocus: setMobileFocus, activeTool: setActiveTool, task: setTask, selectedQuality: setSelectedQuality, isCommitModalOpen: setIsCommitModalOpen }, patch, entryView);
      return {
        ...result, canLeave: () => draftCanLeave('commit'), leave: next => {
          if (effectsStep && next && /^X[1-5]$/.test(next.id)) return;
          if (draftCanLeave('commit')) result.leave?.();
        }
      };
    },
  });

  // Processing & Poller (derived live from useDawStore.operations — unlimited concurrent ops)
  const operations = useDawStore((s) => s.operations);
  const activeOps = operations.filter((op) => op.status === 'submitting' || op.status === 'pending' || op.status === 'processing');
  const activeOpCount = activeOps.length;
  const isSeparating = activeOps.some((op) => Boolean(op.isolate));
  const [progress, setProgress] = useState<number | undefined>(undefined);
  const [toolboxRevision, setToolboxRevision] = useState(0);
  const pollTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const streamControllersRef = useRef<Map<string, AbortController>>(new Map());
  const lyricsPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lyricsReqSeqRef = useRef(0);
  const scopeRef = useRef(0);
  const sessionRef = useRef(false);
  useEffect(() => {
    scopeRef.current++;
    userSelectedQualityRef.current = false;
    setProgress(undefined);
    setPrompt('');
    setLyrics('');
    setParameters({});
    setVocalLanguage('');
    setHasExistingLyrics(false);
    setIsTranscribingLyrics(false);
    setLyricsAlignment(null);
    setIsAligningLyrics(false);
    const leave = () => {
      scopeRef.current++;
      for (const timer of pollTimersRef.current.values()) clearTimeout(timer);
      pollTimersRef.current.clear();
      for (const ctrl of streamControllersRef.current.values()) ctrl.abort();
      streamControllersRef.current.clear();
      if (lyricsPollTimerRef.current) {
        clearTimeout(lyricsPollTimerRef.current);
        lyricsPollTimerRef.current = null;
      }
    };
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); leave(); };
  }, [song.id, readAddress]);

  // Single unified non-blocking poller against /api/lyrics/:id?scope=editor (serialized via lyricsReqSeqRef so polls never race explicit Sync/Extract)
  const pollSongLyrics = useCallback((targetSongId: string, attempt = 0) => {
    const effectiveAddress = readAddress || song.creator || '';
    if (lyricsPollTimerRef.current) {
      clearTimeout(lyricsPollTimerRef.current);
      lyricsPollTimerRef.current = null;
    }
    const scope = scopeRef.current;
    const seq = ++lyricsReqSeqRef.current;
    void (async () => {
      try {
        const data = await fetchEditorLyrics(targetSongId, {
          language: vocalLanguage || undefined,
          userAddress: effectiveAddress || undefined,
        });
        if (
          seq !== lyricsReqSeqRef.current ||
          scope !== scopeRef.current ||
          useDawStore.getState().songId !== targetSongId
        ) {
          return;
        }
        if (
          data.alignment &&
          Array.isArray(data.alignment.lines) &&
          data.alignment.lines.some((l) => typeof l?.start === 'number')
        ) {
          setLyricsAlignment(data.alignment);
          useDawStore.setState({ lyricsAlignment: data.alignment });
        }
        if (typeof data.lyrics === 'string' && data.lyrics.trim() && data.lyrics.trim() !== '[Instrumental]') {
          useDawStore.setState({ lyrics: data.lyrics });
          setLyrics(prev => {
            if (!prev) return data.lyrics;
            if (collapseWhitespace(prev) === collapseWhitespace(data.lyrics)) {
              return data.lyrics;
            }
            return prev;
          });
          setHasExistingLyrics(true);
        }
        if ((data.status === 'transcribing' || data.status === 'aligning') && attempt < 20) {
          setIsTranscribingLyrics(data.status === 'transcribing');
          setIsAligningLyrics(data.status === 'aligning');
          lyricsPollTimerRef.current = setTimeout(() => {
            pollSongLyrics(targetSongId, attempt + 1);
          }, 2500);
        } else {
          setIsTranscribingLyrics(false);
          setIsAligningLyrics(false);
        }
      } catch {
        if (seq === lyricsReqSeqRef.current) {
          setIsTranscribingLyrics(false);
          setIsAligningLyrics(false);
        }
      }
    })();
  }, [readAddress, song.creator, vocalLanguage]);

  const wipHydratedRef = useRef<boolean>(false);
  const lastWipRef = useRef<any>(null);

  // Fetch real takes, commits, and multitrack stems from API
  const loadSongData = useCallback(async ({ hydrateWip = true } = {}) => {
    const effectiveAddress = readAddress || song.creator || '';
    const storageAddress = readAddress || song.creator || 'public';
    const scope = scopeRef.current;

    const fetchAndHydrateRemoteWip = async () => {
      try {
        const wipRes = await api.fetch(`/api/editing/wip/${encodeURIComponent(song.id)}`, {
          ...(effectiveAddress ? { userAddress: effectiveAddress } : {}),
        });
        if (wipRes.ok) {
          const wipData = await wipRes.json();
          if (wipData?.wip && scope === scopeRef.current && useDawStore.getState().songId === song.id) {
            const remoteUpdatedAt = Number(wipData.wip.updatedAt || 0);
            const localUpdatedAt = Number(lastWipRef.current?.updatedAt || 0);
            if (!lastWipRef.current || remoteUpdatedAt >= localUpdatedAt) {
              lastWipRef.current = wipData.wip;
              writeWipCache(song.id, wipData.wip);
              useDawStore.getState().hydrateWipSnapshot(wipData.wip);
            }
          }
        }
      } catch { }
    };

    try {
      const history = await queryClient.fetchQuery({
        queryKey: ['history', song.id, effectiveAddress || 'public'], staleTime: 0,
        queryFn: async () => {
          const response = await api.fetch(`/api/editing/history/${song.id}`, effectiveAddress ? { userAddress: effectiveAddress } : {});
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not load song history');
          return result;
        },
      });
      if (scope !== scopeRef.current || useDawStore.getState().songId !== song.id) return;
      setTakes(history.takes);
      setCommits(history.commits);
      const baseTake =
        history.takes.find((t: Take) => t.task === 'text2music') ??
        history.takes.find((t: Take) => t.is_active);
      const initialLyrics =
        history.takes.find((t: Take) => t.is_active && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics ??
        history.takes.find((t: Take) => t.task === 'text2music' && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics ??
        history.takes.find((t: Take) => t.task === 'extract' && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics;
      const initialAlignment =
        history.takes
          .map((t: Take) => (t.provenance?.parameters as any)?.lyricsAlignment)
          .find((a: any) => a && Array.isArray(a.lines) && a.lines.some((l: any) => typeof l?.start === 'number')) ?? null;
      const alignmentSource =
        history.takes
          .map((t: Take) => (t.provenance?.parameters as any)?.lyricsAlignmentSource)
          .find((s: any) => s === 'vocals' || s === 'master') ?? null;
      if (initialAlignment) {
        setLyricsAlignment(initialAlignment);
      }
      const hasVocalsStem =
        Array.isArray(history.stems) &&
        history.stems.some((s: any) => String(s.name || s.stem_type || '').toLowerCase() === 'vocals' && s.url);
      const hasPlayableAudio =
        Boolean(song.url) ||
        (Array.isArray(history.stems) && history.stems.some((s: any) => Boolean(s?.url))) ||
        (Array.isArray(history.takes) && history.takes.some((t: any) => Boolean(t?.url)));
      const isInstrumentalSong =
        baseTake?.lyrics === '[Instrumental]' ||
        Boolean((baseTake?.provenance?.parameters as any)?.submitted?.instrumental);
      const shouldUpgradeToVocalsAlignment = Boolean(
        hasVocalsStem && initialAlignment && alignmentSource === 'master',
      );
      if (initialLyrics) {
        setLyrics(prev => prev || initialLyrics);
        setHasExistingLyrics(true);
        setIsTranscribingLyrics(false);
        if ((!initialAlignment || shouldUpgradeToVocalsAlignment) && hasPlayableAudio && !isInstrumentalSong) {
          pollSongLyrics(song.id);
        }
      } else if (hasPlayableAudio && !isInstrumentalSong) {
        pollSongLyrics(song.id);
      }
      if (baseTake?.provenance?.parameters) {
        const rawParams = baseTake.provenance.parameters as Record<string, any>;
        const submitted = (rawParams.submitted ?? rawParams) as Record<string, any>;
        const resolved = (rawParams.resolved ?? {}) as Record<string, any>;
        const explicitSubmittedLang =
          rawParams.submitted?.vocalLanguage ||
          rawParams.submitted?.vocal_language ||
          resolved.language ||
          resolved.vocalLanguage ||
          resolved.vocal_language;
        if (typeof explicitSubmittedLang === 'string' && explicitSubmittedLang && explicitSubmittedLang !== 'unknown') {
          setVocalLanguage(explicitSubmittedLang);
        }
        setParameters(prev => {
          const next = { ...prev };
          const baseBpm = submitted.bpm ?? resolved.bpm;
          const baseKey = submitted.keyScale ?? submitted.keyscale ?? submitted.key_scale ?? resolved.keyScale ?? resolved.keyscale ?? resolved.key_scale;
          const baseTimeSig = submitted.timeSignature ?? submitted.time_signature ?? submitted.timesignature ?? resolved.timesignature;
          if (baseBpm && !next.bpm) next.bpm = Number(baseBpm);
          if (baseKey && !next.keyScale && String(baseKey).toLowerCase() !== 'n/a') next.keyScale = String(baseKey);
          if (baseTimeSig && !next.timeSignature) next.timeSignature = String(baseTimeSig);
          return next;
        });
        const baseBpm = Number(submitted.bpm ?? resolved.bpm);
        if (Number.isFinite(baseBpm) && baseBpm > 0 && useDawStore.getState().bpmSource !== 'user') {
          useDawStore.getState().setBpm(baseBpm, 'song');
          dawEngine.setBpm(baseBpm);
        }
      }
      const completed = new Set(history.takes.map((take: Take) => take.provenance?.taskId).filter(Boolean));
      useDawStore.setState(state => ({ operations: state.operations.filter(operation => !completed.has(operation.id)) }));
      if (!sessionRef.current) { restoreSession(history.commits); sessionRef.current = true; }
      syncStems(history.stems);
      if (Array.isArray(history.stemRefreshTasks) && history.stemRefreshTasks.length > 0) {
        useDawStore.getState().watchStemRefreshTasks(song.id, history.stemRefreshTasks, effectiveAddress);
      }
      if (hydrateWip && lastWipRef.current) {
        useDawStore.getState().hydrateWipSnapshot(lastWipRef.current);
      }
      if (hydrateWip) await fetchAndHydrateRemoteWip();
      wipHydratedRef.current = true;
      applyPendingSelection(true);
      const state = useDawStore.getState();
      writeProject({ song: { ...song, url: state.tracks.find(track => track.id === 'master')?.clips[0]?.url ?? song.url, duration: state.duration }, ...history, session: { tracks: state.tracks, originals: state.originals, operations: state.operations, bpm: state.bpm } }, storageAddress);
    } catch (err) {
      if (hydrateWip) await fetchAndHydrateRemoteWip();
      wipHydratedRef.current = true;
      applyPendingSelection(true);
    }
  }, [song, readAddress, setTakes, setCommits, syncStems, restoreSession, queryClient, pollSongLyrics, applyPendingSelection]);

  const activeSongIdRef = useRef<string | null>(null);

  // Initialize DAW Engine and Project Store on Mount
  useEffect(() => {
    const isNewSong = activeSongIdRef.current !== song.id;
    if (isNewSong) {
      dawEngine.resetProject();
      activeSongIdRef.current = song.id;
      wipHydratedRef.current = false;
      lastWipRef.current = null;
      setPrompts({});
    } else if (sessionRef.current) {
      return;
    }
    const initialDur = typeof song.duration === 'number' && song.duration > 0 ? song.duration : 60;
    const cached =
      (readAddress ? readProject(song.id, readAddress) : null) ??
      (song.creator ? readProject(song.id, song.creator) : null) ??
      readProject(song.id, 'public');
    sessionRef.current = Boolean(cached?.session || cached?.commits.some(commit => Array.isArray(commit.timeline_snapshot?.tracks)));
    initProject(song.id, song.title, initialDur, song.url, cached ?? undefined);

    try {
      const rawLocalWip = localStorage.getItem(`wip:${song.id}`);
      if (rawLocalWip) {
        const parsedLocalWip = JSON.parse(rawLocalWip);
        if (parsedLocalWip && typeof parsedLocalWip === 'object') {
          lastWipRef.current = parsedLocalWip;
          useDawStore.getState().hydrateWipSnapshot(parsedLocalWip);
        }
      }
    } catch { }

    if (isNewSong) {
      try {
        const rawSel = sessionStorage.getItem('rawchunks_editor_selection');
        if (rawSel) {
          const parsed = JSON.parse(rawSel) as {
            songId?: string;
            family?: string;
            start?: number;
            end?: number;
          };
          const matchesTarget =
            parsed?.songId === song.id ||
            (Boolean(parsed?.family) && (song.family === parsed.family || song.basis === parsed.songId));
          if (
            matchesTarget &&
            typeof parsed.start === 'number' &&
            typeof parsed.end === 'number' &&
            Number.isFinite(parsed.start) &&
            Number.isFinite(parsed.end)
          ) {
            pendingSelectionRef.current = { start: parsed.start, end: parsed.end };
            sessionStorage.removeItem('rawchunks_editor_selection');
          }
        }
      } catch { }
    }
    applyPendingSelection(false);

    const master = useDawStore.getState().tracks.find(track => track.id === 'master')?.clips[0];
    if (master) {
      void dawEngine.loadClip('master', master.id, master.url, master.startTime, master.offset, master.duration);
    }
  }, [song.id, song.url, song.family, song.basis, readAddress, initProject, applyPendingSelection]);

  useEffect(() => {
    dawEngine.setTimeCallback((seconds) => {
      setPlayhead(seconds);
    });
  }, [setPlayhead]);

  useEffect(() => {
    return () => {
      activeSongIdRef.current = null;
      dawEngine.resetProject();
      for (const timer of pollTimersRef.current.values()) clearTimeout(timer);
      pollTimersRef.current.clear();
    };
  }, [song.id]);

  useEffect(() => { void loadSongData(); }, [loadSongData]);

  const lastScheduledSynthRef = useRef<Map<string, string>>(new Map());
  const synthScheduleSignature = useMemo(() => {
    return tracks
      .filter((t) => t.type === 'pianoroll' || t.type === 'sequencer' || t.type === 'strudel')
      .map((t) => JSON.stringify({
        id: t.id,
        type: t.type,
        mounted: t.mounted,
        muted: t.mixer?.muted ?? t.muted,
        solo: t.mixer?.solo ?? t.solo,
        activeVersionId: t.activeVersionId,
        notes: t.pianoRollNotes,
        voices: t.sequencerVoices,
        code: t.strudelCode,
      }))
      .join('|');
  }, [tracks]);

  useEffect(() => {
    const currentMap = new Map<string, string>();
    for (const track of useDawStore.getState().tracks) {
      if (track.type === 'pianoroll' || track.type === 'sequencer' || track.type === 'strudel') {
        const trackSig = JSON.stringify({
          type: track.type,
          mounted: track.mounted,
          muted: track.mixer?.muted ?? track.muted,
          solo: track.mixer?.solo ?? track.solo,
          activeVersionId: track.activeVersionId,
          notes: track.pianoRollNotes,
          voices: track.sequencerVoices,
          code: track.strudelCode,
        });
        currentMap.set(track.id, trackSig);
        if (lastScheduledSynthRef.current.get(track.id) !== trackSig) {
          dawEngine.scheduleTrack(track);
        }
      }
    }
    lastScheduledSynthRef.current = currentMap;
  }, [synthScheduleSignature]);

  // Master Transport Controls
  const handleTogglePlay = async () => {
    if (isPlaying) {
      dawEngine.pauseTransport();
      setPlaying(false);
    } else {
      try {
        const state = useDawStore.getState();
        const selId = state.selectedTrackId;
        const isLaneSelected = Boolean(
          selId &&
          selId !== 'master' &&
          state.tracks.some((t) => t.id === selId && !t.activeTakeId)
        );
        if (isLaneSelected && selId) {
          dawEngine.auditionTrack(selId);
        } else {
          await dawEngine.startTransport();
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Could not play the arrangement');
      }
    }
  };

  const handleStop = () => {
    dawEngine.stopTransport();
    setPlaying(false);
    setPlayhead(0);
  };

  const handleReturnToZero = () => {
    dawEngine.seek(0);
    setPlayhead(0, true);
  };

  const handleToggleLoop = () => {
    const nextLoop = !loop;
    setLoop(nextLoop);
    if (selection) {
      dawEngine.setLoop(nextLoop, selection.start, selection.end);
    } else {
      dawEngine.setLoop(nextLoop, 0, duration > 0 ? duration : song.duration);
    }
  };

  const handleAuditionSelection = () => {
    if (selection) {
      void dawEngine.auditionSection(selection.start, selection.end, false).catch(error => toast.error(error instanceof Error ? error.message : 'Could not play the section'));
    }
  };

  const handleEditSection = useCallback(() => {
    const sel = useDawStore.getState().selection;
    if (sel) {
      setTask('edit');
      setMobileFocus('studio');
      setToolboxRevision(value => value + 1);
      requestAnimationFrame(() => {
        const promptInput = document.querySelector<HTMLInputElement>('input[name="studio-prompt"]');
        if (promptInput) {
          promptInput.focus();
          promptInput.select();
        }
      });
    } else {
      toast.error('Select a region on the timeline first to edit');
    }
  }, [setTask]);

  // Central DAW Keyboard Shortcuts (Cmd/Ctrl+Z/Shift+Z/Y/X/C/V/D/S/A, Del/Backspace, Space, Shift+Space, Arrows, [/], L, 0, M, S, R, Esc, ?)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      dispatchDawShortcut(e, {
        onUndo: handleUndo,
        onRedo: handleRedo,
        onCut: handleCutSegment,
        onCopy: handleCopySegment,
        onPaste: handlePasteSegment,
        onDelete: handleDeleteSegment,
        onSave: () => {
          setCommitMessage((prev) => prev || `Edit snapshot (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`);
          setIsCommitModalOpen(true);
        },
        onSelectAll: () => {
          const st = useDawStore.getState();
          const totalDur = st.duration > 0 ? st.duration : song.duration || 60;
          setSelection({ start: 0, end: Number(totalDur.toFixed(3)) });
        },
        onTogglePlay: () => {
          void handleTogglePlay();
        },
        onAuditionSelection: handleAuditionSelection,
        onToggleLoop: handleToggleLoop,
        onReturnToZero: handleReturnToZero,
        onNudgePlayhead: (dir, coarse) => {
          const st = useDawStore.getState();
          const activeBpm = st.bpm > 0 ? st.bpm : 120;
          const totalDur = st.duration > 0 ? st.duration : song.duration || 60;
          const beatSec = 60 / activeBpm;
          const step = coarse ? beatSec * 4 : beatSec;
          const next = Math.max(0, Math.min(totalDur, st.playhead + dir * step));
          dawEngine.seek(next);
          setPlayhead(next, true);
        },
        onNudgeSelection: (dir, coarse) => {
          const st = useDawStore.getState();
          if (!st.selection) return;
          const activeBpm = st.bpm > 0 ? st.bpm : 120;
          const totalDur = st.duration > 0 ? st.duration : song.duration || 60;
          const beatSec = 60 / activeBpm;
          const step = coarse ? beatSec * 4 : beatSec;
          const span = Math.max(0.5, st.selection.end - st.selection.start);
          const nextStart = Math.max(0, Math.min(Math.max(0, totalDur - span), st.selection.start + dir * step));
          const nextEnd = Math.min(totalDur, nextStart + span);
          setSelection({
            start: Number(nextStart.toFixed(3)),
            end: Number(nextEnd.toFixed(3)),
          });
        },
        onToggleMute: () => {
          const targetId = selectedTrackId || 'master';
          const st = useDawStore.getState();
          const track = st.tracks.find((t) => t.id === targetId);
          if (track) {
            const currentMuted = track.mixer?.muted ?? track.muted ?? false;
            st.updateTrackMixer(targetId, { muted: !currentMuted });
          }
        },
        onToggleSolo: () => {
          const targetId = selectedTrackId || 'master';
          const st = useDawStore.getState();
          const track = st.tracks.find((t) => t.id === targetId);
          if (track) {
            const currentSolo = track.mixer?.solo ?? track.solo ?? false;
            st.updateTrackMixer(targetId, { solo: !currentSolo });
          }
        },
        onEditSection: handleEditSection,
        onClearSelection: () => setSelection(null),
        onToggleHelp: () => setIsShortcutsOpen((prev) => !prev),
        hasSelection: () => {
          const sel = useDawStore.getState().selection;
          return Boolean(sel && sel.end > sel.start + 0.01);
        },
        hasClipboard: () => Boolean(useDawStore.getState().clipboard?.clips.length),
      });
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isPlaying,
    loop,
    selection,
    selectedTrackId,
    takes,
    setSelection,
    setPlayhead,
    handleUndo,
    handleRedo,
    handleCutSegment,
    handleCopySegment,
    handlePasteSegment,
    handleDeleteSegment,
    handleEditSection,
    song.duration,
  ]);

  // Track Creation via '+' Tool Selector (opens draft modal without eager stemming)
  const handleAddTrack = (type: TrackType) => {
    if (type === 'pianoroll' || type === 'sequencer' || type === 'strudel') {
      if (type === 'pianoroll') setActiveTool('keys');
      if (type === 'sequencer') setActiveTool('drums');
      if (type === 'strudel') setActiveTool('strudel');
      openSynthModal(type);
    } else if (type === 'sample') {
      setActiveTool('sample');
    } else {
      addTrack(type);
    }
    setMobileFocus('toolbox');
    setToolboxRevision((v) => v + 1);
  };

  // Commit Snapshot
  const handleCreateCommit = async () => {
    if (!commitMessage.trim()) {
      toast.error('Add a short description first');
      return;
    }
    if (!effectiveAddress) {
      toast.error('Sign in to save snapshots');
      return;
    }
    try {
      const st = useDawStore.getState();
      const res = await api.fetch('/api/editing/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          songId: song.id,
          userAddress: effectiveAddress,
          message: commitMessage,
          snapshot: {
            tracks,
            bpm,
            duration,
            originals: st.originals,
            sectionEdits: st.sectionEdits,
          },
        }),
      });

      if (!res.ok) throw new Error('Failed to create commit');
      toast.success('Snapshot saved');
      setIsCommitModalOpen(false);
      setCommitMessage('');
      await loadSongData();
    } catch (err: any) {
      toast.error(err.message || 'Could not save snapshot');
    }
  };

  const showResult = async (data: { take?: Take; stems?: any[] }) => {
    if (data.take) {
      const outDur = Number(data.take.provenance?.outputDuration);
      if (Number.isFinite(outDur) && outDur > useDawStore.getState().duration) {
        useDawStore.getState().setDuration(outDur);
      }
      useDawStore.getState().upsertTake(data.take);
    }
    if (Array.isArray(data.stems) && data.stems.length > 0) {
      useDawStore.getState().syncStems(data.stems);
    }
    if (data.take) {
      if (isFullSongRemixTake(data.take)) {
        setSelectedTrackId('master');
        toast.success('Remix ready');
      } else if (isLayerTake(data.take)) {
        const stemType = layerTrackName(data.take);
        const laneTrack = useDawStore.getState().tracks.find(t => t.stemType === stemType);
        setSelectedTrackId(laneTrack?.id ?? 'master');
        setSelection(interval(data.take, useDawStore.getState().duration));
        toast.success('Layer ready');
      } else {
        const currentState = useDawStore.getState();
        const isAlreadyMounted = currentState.tracks.some(
          t => t.id === data.take!.id && t.activeTakeId === data.take!.id,
        );
        if (!isAlreadyMounted) {
          await currentState.toggleTake(data.take.id);
        }
        setSelectedTrackId(data.take.id);
        setSelection(interval(data.take, useDawStore.getState().duration));
        toast.success('Section ready');
      }
    } else {
      toast.success('Tracks ready');
    }
    void loadSongData({ hydrateWip: false });
  };

  const pollTask = (job: { taskId: string; task: Task; stemId?: string }, address: string) => {
    const scope = scopeRef.current;
    const prevTimer = pollTimersRef.current.get(job.taskId);
    if (prevTimer) clearTimeout(prevTimer);
    pollTimersRef.current.delete(job.taskId);
    const prevCtrl = streamControllersRef.current.get(job.taskId);
    if (prevCtrl) prevCtrl.abort();

    const controller = new AbortController();
    streamControllersRef.current.set(job.taskId, controller);

    const query = new URLSearchParams({ songId: song.id, task: job.task, userAddress: address });
    if (job.stemId) query.set('stemId', job.stemId);

    void (async () => {
      let settled = false;
      try {
        await watch(`/api/editing/events/${encodeURIComponent(job.taskId)}?${query}`, controller.signal, async (data) => {
          if (scope !== scopeRef.current) return true;
          if (!data || !data.status) return false;
          if (data.status === 'error') {
            throw new Error(data.error || 'Audio processing failed');
          }
          if (typeof data.progress === 'number') {
            setProgress(data.progress);
          }
          useDawStore.setState(state => ({
            operations: state.operations.map(item =>
              item.id === job.taskId ? { ...item, status: data.status, progress: data.progress ?? item.progress } : item
            ),
          }));
          if (data.status === 'ready') {
            settled = true;
            streamControllersRef.current.delete(job.taskId);
            setProgress(100);
            await showResult(data);
            useDawStore.setState(state => ({ operations: state.operations.filter(item => item.id !== job.taskId) }));
            return true;
          }
          return false;
        }, { userAddress: address });
      } catch (error) {
        if (scope !== scopeRef.current || controller.signal.aborted) return;
        settled = true;
        streamControllersRef.current.delete(job.taskId);
        const message = error instanceof Error ? error.message : 'Failed to check audio status';
        useDawStore.setState(state => ({ operations: state.operations.filter(item => item.id !== job.taskId) }));
        toast.error(message);
      } finally {
        if (streamControllersRef.current.get(job.taskId) === controller) {
          streamControllersRef.current.delete(job.taskId);
        }
        if (settled) {
          void refreshSession().catch(() => { });
          void refreshCredits().catch(() => { });
        }
      }
    })();
  };

  useEffect(() => {
    const storageAddress = readAddress || song.creator || 'public';
    let saveTimer: ReturnType<typeof setTimeout> | null = null;

    const persistLocalAndRemote = (state: ReturnType<typeof useDawStore.getState>, syncRemote = true) => {
      if (!wipHydratedRef.current || state.songId !== song.id) return;
      const cached =
        (readAddress ? readProject(song.id, readAddress) : null) ??
        (song.creator ? readProject(song.id, song.creator) : null) ??
        readProject(song.id, 'public');
      const masterUrl = state.tracks.find(track => track.id === 'master')?.clips[0]?.url ?? cached?.song.url ?? song.url;
      const updatedSong = { ...(cached?.song ?? song), url: masterUrl, duration: state.duration };
      const updatedStems = (cached?.stems ?? []).map(stem =>
        stem.name?.toLowerCase() === 'master' || stem.id.startsWith('stem-master') || stem.id.startsWith('stm-master')
          ? { ...stem, url: masterUrl }
          : stem
      );
      writeProject(
        {
          song: updatedSong,
          stems: updatedStems,
          takes: state.takes,
          commits: state.commits,
          session: {
            tracks: state.tracks,
            originals: state.originals,
            operations: state.operations,
            bpm: state.bpm,
          },
        },
        storageAddress,
      );
      try {
        const raw = sessionStorage.getItem('rawchunks_editing_song');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed?.id === song.id) {
            sessionStorage.setItem('rawchunks_editing_song', JSON.stringify({ ...parsed, url: masterUrl, duration: state.duration }));
          }
        }
      } catch { }

      const wipSnapshot = {
        ...state.buildWipSnapshot(),
        updatedAt: Date.now(),
      };
      lastWipRef.current = wipSnapshot;
      writeWipCache(song.id, wipSnapshot);

      if (syncRemote) {
        void api.fetch(`/api/editing/wip/${encodeURIComponent(song.id)}`, {
          method: 'PUT',
          ...(readAddress ? { userAddress: readAddress } : {}),
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...wipSnapshot,
            userAddress: storageAddress,
            wip: wipSnapshot,
          }),
        }).catch(() => { });
      }
    };

    const unsub = useDawStore.subscribe((state, previous) => {
      if (!wipHydratedRef.current || state.songId !== song.id) return;
      if (
        state.tracks !== previous.tracks ||
        state.bpm !== previous.bpm ||
        state.originals !== previous.originals ||
        state.sectionEdits !== previous.sectionEdits
      ) {
        useDawStore.getState().recordPassiveHistory(previous);
      }
      if (
        state.tracks !== previous.tracks ||
        state.takes !== previous.takes ||
        state.commits !== previous.commits ||
        state.operations !== previous.operations ||
        state.originals !== previous.originals ||
        state.bpm !== previous.bpm ||
        state.sectionEdits !== previous.sectionEdits ||
        state.sectionGain !== previous.sectionGain ||
        state.sectionLow !== previous.sectionLow ||
        state.sectionMid !== previous.sectionMid ||
        state.sectionHigh !== previous.sectionHigh
      ) {
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          saveTimer = null;
          persistLocalAndRemote(useDawStore.getState(), true);
        }, 500);
      }
    });

    const handleFlush = () => {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      persistLocalAndRemote(useDawStore.getState(), true);
    };
    window.addEventListener('pagehide', handleFlush);
    window.addEventListener('beforeunload', handleFlush);

    return () => {
      window.removeEventListener('pagehide', handleFlush);
      window.removeEventListener('beforeunload', handleFlush);
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
        persistLocalAndRemote(useDawStore.getState(), true);
      }
      unsub();
    };
  }, [song, readAddress]);

  useEffect(() => {
    if (!readAddress) return;
    const pendingOps = useDawStore.getState().operations.filter(operation => ['pending', 'processing'].includes(operation.status));
    for (const pending of pendingOps) {
      pollTask({ taskId: pending.id, task: pending.task as Task, stemId: pending.stemId }, readAddress);
    }
  }, [song.id, readAddress]);

  // Demix Stems (free — requires authenticated song ownership only)
  const handleIsolateStems = async () => {
    if (isSeparating) return;
    if (!addressRef.current) {
      if (!await openGate({ steps: ['login'] })) return;
    }
    const activeAddress = addressRef.current;
    if (!activeAddress) return;
    setProgress(undefined);
    const operation = crypto.randomUUID();
    const scope = scopeRef.current;
    useDawStore.setState(state => ({ operations: [...state.operations, { id: operation, task: 'extract', status: 'submitting', isolate: true }] }));
    try {
      const res = await api.fetch('/api/editing/isolate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          songId: song.id,
          userAddress: activeAddress,
          stemType: 'all',
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to separate stems');
      }

      const data = await res.json();
      if (scope !== scopeRef.current) return;
      useDawStore.setState(state => ({ operations: state.operations.map(item => item.id === operation ? { ...item, id: data.taskId ?? operation, status: data.status } : item) }));
      if (data.status === 'ready') {
        setProgress(100);
        if (Array.isArray(data.stems) && data.stems.length > 0) {
          useDawStore.getState().syncStems(data.stems);
        }
        void loadSongData();
        useDawStore.setState(state => ({ operations: state.operations.filter(item => item.id !== (data.taskId ?? operation)) }));
        toast.success('Tracks separated');
        return;
      }
      toast.success('Separating tracks...');
      if (data.taskId) {
        pollTask({ taskId: data.taskId, task: data.task, stemId: data.stemId }, activeAddress);
      }
    } catch (err: any) {
      if (scope !== scopeRef.current) return;
      useDawStore.setState(state => ({ operations: state.operations.filter(item => item.id !== operation) }));
      toast.error(err.message || 'Stem isolation failed');
    }
  };

  // Explicit on-demand Scribe lyrics extraction via unified /api/lyrics/:id (cancels any active poll)
  const handleExtractLyrics = useCallback(async () => {
    const addr = effectiveAddress || readAddress;
    if (!addr) {
      toast.error('Connect your account to extract lyrics');
      return;
    }
    if (isTranscribingLyrics || isAligningLyrics) return;
    if (lyricsPollTimerRef.current) {
      clearTimeout(lyricsPollTimerRef.current);
      lyricsPollTimerRef.current = null;
    }
    const seq = ++lyricsReqSeqRef.current;
    setIsTranscribingLyrics(true);
    const scope = scopeRef.current;
    try {
      const data = await syncEditorLyrics(song.id, {
        userAddress: addr,
        vocalLanguage: vocalLanguage || undefined,
        mode: 'extract',
      });
      if (seq !== lyricsReqSeqRef.current || scope !== scopeRef.current || useDawStore.getState().songId !== song.id) return;
      if (data.alignment && Array.isArray(data.alignment.lines) && data.alignment.lines.length > 0) {
        setLyricsAlignment(data.alignment);
        useDawStore.setState({ lyricsAlignment: data.alignment });
      }
      if (typeof data.lyrics === 'string' && data.lyrics.trim()) {
        setLyrics(data.lyrics);
        useDawStore.setState({ lyrics: data.lyrics });
        setHasExistingLyrics(data.lyrics.trim() !== '[Instrumental]');
        toast.success('Lyrics extracted & synced to timeline');
      } else {
        toast.info('No vocals detected in this track');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Could not extract lyrics');
    } finally {
      if (seq === lyricsReqSeqRef.current && scope === scopeRef.current) {
        setIsTranscribingLyrics(false);
      }
    }
  }, [effectiveAddress, readAddress, isTranscribingLyrics, isAligningLyrics, song.id, vocalLanguage]);

  // Explicit forced-alignment of existing/edited lyrics via unified /api/lyrics/:id (cancels any active poll)
  const handleAlignLyrics = useCallback(async (customLyrics?: string) => {
    const addr = effectiveAddress || readAddress;
    if (!addr) {
      toast.error('Connect your account to sync lyrics');
      return;
    }
    const textToAlign = (customLyrics ?? lyrics).trim();
    if (!textToAlign || textToAlign === '[Instrumental]') {
      toast.info('Add or extract lyrics first before syncing to timeline');
      return;
    }
    if (isAligningLyrics || isTranscribingLyrics) return;
    if (lyricsPollTimerRef.current) {
      clearTimeout(lyricsPollTimerRef.current);
      lyricsPollTimerRef.current = null;
    }
    const seq = ++lyricsReqSeqRef.current;
    setIsAligningLyrics(true);
    const scope = scopeRef.current;
    try {
      const data = await syncEditorLyrics(song.id, {
        userAddress: addr,
        vocalLanguage: vocalLanguage || undefined,
        lyrics: textToAlign,
        mode: 'align',
      });
      if (seq !== lyricsReqSeqRef.current || scope !== scopeRef.current || useDawStore.getState().songId !== song.id) return;
      if (data.alignment && Array.isArray(data.alignment.lines) && data.alignment.lines.length > 0) {
        setLyricsAlignment(data.alignment);
        useDawStore.setState({ lyricsAlignment: data.alignment, lyrics: textToAlign });
        toast.success('Lyrics synced with timeline');
      } else {
        toast.info('Could not align lyrics to audio');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Could not sync lyrics to timeline');
    } finally {
      if (seq === lyricsReqSeqRef.current && scope === scopeRef.current) {
        setIsAligningLyrics(false);
      }
    }
  }, [effectiveAddress, readAddress, isAligningLyrics, isTranscribingLyrics, lyrics, song.id, vocalLanguage]);

  // AI Task Execution Dispatcher (concurrent — unlimited queued/parallel operations)
  const handleApplyEdit = async (retry = false) => {
    const wasLoggedIn = Boolean(addressRef.current);
    if (!await openGate({ steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'] })) return;
    const activeAddress = addressRef.current;
    if (!activeAddress) return;

    setProgress(undefined);
    const submittedTask = task;
    const operation = crypto.randomUUID();
    const scope = scopeRef.current;
    useDawStore.setState(state => ({ operations: [...state.operations, { id: operation, task, status: 'submitting' }] }));

    try {
      if (!editing || (task !== 'extract' && !selectedQuality)) throw new Error('Music options are unavailable');
      const baseTake = takes.find(t => t.task === 'text2music') ?? takes.find(t => t.is_active);
      const seenContext = new Set<string>();
      const globalCaption = [
        ...(Array.isArray(song.genres) ? song.genres : []),
        ...(Array.isArray(song.production) ? song.production : []),
        ...(Array.isArray(song.mood) ? song.mood : []),
        ...(Array.isArray(song.vocal) ? song.vocal : []),
        ...(Array.isArray(song.tags) ? song.tags : []),
        baseTake?.prompt || '',
      ]
        .map(s => String(s ?? '').trim())
        .filter((s) => {
          const key = s.toLowerCase();
          if (!key || seenContext.has(key)) return false;
          seenContext.add(key);
          return true;
        })
        .join(', ');

      const activeBpm = bpmSource !== 'unknown' && bpm > 0 ? bpm : (typeof parameters.bpm === 'number' ? parameters.bpm : undefined);
      const activeKeyScale = typeof parameters.keyScale === 'string' && parameters.keyScale.trim() ? parameters.keyScale.trim() : undefined;
      const activeTimeSignature = typeof parameters.timeSignature === 'string' && parameters.timeSignature.trim() ? parameters.timeSignature.trim() : undefined;
      const baseVoice = (baseTake?.provenance?.parameters as any)?.voice;

      let endpoint = '/api/editing/edit';
      let payload: any = {
        songId: song.id,
        stemId: (() => { const candidate = takes.find(take => take.id === selectedTrackId); const id = candidate ? source(candidate, tracks) : selectedTrackId; if (!id) throw new Error('The source lane is unavailable'); return id !== 'master' ? id : undefined; })(),
        userAddress: activeAddress,
        modelQuality:
          task === 'extract'
            ? undefined
            : task === 'lego' || task === 'complete'
              ? 'base'
              : selectedQuality,
        bpm: activeBpm,
        keyScale: activeKeyScale,
        timeSignature: activeTimeSignature,
        vocalLanguage: vocalLanguage || undefined,
        globalCaption: task === 'remix' || task === 'extract' ? undefined : (globalCaption || undefined),
        ...(baseVoice?.voiceId ? { voiceId: baseVoice.voiceId, voiceMode: baseVoice.voiceMode, voiceCoverStrength: baseVoice.voiceCoverStrength, refAudioUrl: baseVoice.refAudioUrl } : {}),
        ...Object.fromEntries(Object.entries(parameters).filter(([key]) => editing.parameters[key]?.tasks?.includes(task))),
      };
      if (typeof payload.trackClasses === 'string') payload.trackClasses = payload.trackClasses.split(',').map((value: string) => value.trim()).filter(Boolean);

      if (task === 'edit' && !selection) throw new Error('Select a section to edit');
      const selectedTake = takes.find(take => take.id === selectedTrackId);
      const sourceRegion = selection && selectedTake ? sourceInterval(selectedTake, tracks, selection) : selection;
      const start = sourceRegion?.start;
      const end = sourceRegion?.end;

      const mountedOverlayIds = tracks
        .filter(
          t =>
            t.id === t.activeTakeId &&
            !t.muted &&
            takes.some(
              tk =>
                tk.id === t.id &&
                !tk.provenance?.mergedInto &&
                (!tk.stem_id || tk.provenance?.target === 'master'),
            ),
        )
        .map(t => t.id);

      if (selectedTake && task !== 'lego') {
        payload.sourceTakeId = selectedTake.id;
        payload.srcAudioUrl = selectedTake.url;
      } else if (!payload.stemId && task !== 'lego' && (mountedOverlayIds.length > 0 || useDawStore.getState().originals.length > 0)) {
        try {
          const compositeAudio = await dawEngine.render(['master', ...mountedOverlayIds], duration, true);
          const form = new FormData();
          form.append('file', compositeAudio, 'master-composite.wav');
          const upload = await api.fetch(`/api/editing/source?songId=${encodeURIComponent(song.id)}`, { method: 'POST', body: form });
          const uploaded = await upload.json();
          if (upload.ok && uploaded.url) {
            payload.srcAudioUrl = uploaded.url;
          }
        } catch (err) {
          throw new Error(err instanceof Error ? err.message : 'Failed to render track audio');
        }
      }

      if (task === 'edit') {
        endpoint = '/api/editing/edit';
        payload = {
          ...payload,
          prompt: prompt.trim() ? prompt.trim() : undefined,
          lyrics: lyrics.trim() ? lyrics : undefined,
          start,
          end,
          editMode,
          editStrength,
          editCrossfadeSec: typeof parameters.editCrossfadeSec === 'number' ? parameters.editCrossfadeSec : undefined,
        };
      } else if (task === 'lego') {
        if (!instrument.trim()) throw new Error('Enter the instrument to add');
        if (!prompt.trim()) throw new Error('Describe the new part');
        const replacementOverlayIds = mountedOverlayIds.filter(id => {
          const tk = takes.find(t => t.id === id);
          return tk && tk.task !== 'lego';
        });
        const effectiveLegoIds = legoContextTrackIds.includes('master')
          ? Array.from(new Set([...legoContextTrackIds, ...replacementOverlayIds]))
          : legoContextTrackIds;
        const useDefaultMaster = effectiveLegoIds.length === 1 && effectiveLegoIds[0] === 'master' && useDawStore.getState().originals.length === 0;
        let legoSrcUrl: string | undefined;
        if (!useDefaultMaster) {
          const audio = await dawEngine.render(effectiveLegoIds, duration, true);
          const source = new FormData();
          source.append('file', audio, 'reference.wav');
          const upload = await api.fetch(`/api/editing/source?songId=${encodeURIComponent(song.id)}`, { method: 'POST', body: source });
          const uploaded = await upload.json();
          if (!upload.ok || !uploaded.url) throw new Error(uploaded.error || 'Could not save reference audio');
          legoSrcUrl = uploaded.url;
        }
        const isVocalInstrument = instrument.trim() === 'vocals' || instrument.trim() === 'backing_vocals';
        endpoint = '/api/editing/layer';
        payload = {
          ...payload,
          stemId: undefined,
          ...(legoSrcUrl ? { srcAudioUrl: legoSrcUrl } : {}),
          trackName: instrument.trim(),
          prompt: prompt.trim(),
          lyrics: isVocalInstrument ? (lyrics.trim() ? lyrics : undefined) : '[Instrumental]',
          vocalLanguage: vocalLanguage || undefined,
          globalCaption: globalCaption || undefined,
          start,
          end,
          audioDuration: duration,
          legoContextTrackIds,
        };
      } else if (task === 'complete') {
        if (!prompt.trim()) throw new Error('Describe the accompaniment');
        const defaultCompleteClasses = editing.completePresets?.[0]?.trackClasses;
        endpoint = '/api/editing/apply';
        payload = {
          ...payload,
          task: 'complete',
          prompt: prompt.trim(),
          lyrics: lyrics.trim() ? lyrics : undefined,
          trackClasses: Array.isArray(payload.trackClasses) && payload.trackClasses.length > 0 ? payload.trackClasses : defaultCompleteClasses,
          start,
          end,
          audioDuration: duration,
        };
      } else if (task === 'extend') {
        endpoint = '/api/editing/extend';
        payload = {
          ...payload,
          prompt: prompt.trim() ? prompt.trim() : undefined,
          lyrics: lyrics.trim() ? lyrics : undefined,
          start,
          end,
          audioDuration: targetDuration,
        };
      } else if (task === 'remix') {
        if (!prompt.trim()) throw new Error('Describe the remix style');
        endpoint = '/api/editing/remix';
        payload = {
          ...payload,
          prompt: prompt.trim(),
          lyrics: lyrics.trim() ? lyrics : undefined,
          start,
          end,
          remixStrength,
          remixMode,
        };
      } else if (task === 'extract') {
        const normalizedStem = (stemType && stemType !== 'all' ? stemType : 'vocals').trim().toLowerCase();
        endpoint = '/api/editing/extract';
        payload = {
          ...payload,
          task: 'extract',
          trackName: normalizedStem,
          modelQuality: 'base',
          start,
          end,
        };
      }

      const res = await api.fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        if (res.status === 402) {
          useDawStore.setState(state => ({ operations: state.operations.filter(item => item.id !== operation) }));
          if (!retry && await openGate({ steps: ['terms', 'funding'], reason: 'Session budget exhausted' })) return handleApplyEdit(true);
          return;
        }
        const err = await res.json();
        throw new Error(err.error || `Could not start ${taskLabel(task)}`);
      }

      const data = await res.json();
      if (scope !== scopeRef.current) return;
      setPrompts((prev) => ({ ...prev, [submittedTask]: '' }));
      useDawStore.setState(state => ({ operations: state.operations.map(item => item.id === operation ? { ...item, id: data.taskId ?? operation, status: data.status, stemId: data.stemId } : item) }));
      if (data.status === 'ready') {
        setProgress(100);
        await showResult(data);
        useDawStore.setState(state => ({ operations: state.operations.filter(item => item.id !== (data.taskId ?? operation)) }));
        return;
      }
      toast.success(useDawStore.getState().operations.length > 1 ? `Queued ${taskLabel(task)}` : 'Processing audio...');
      if (data.taskId) {
        pollTask({ taskId: data.taskId, task: data.task, stemId: data.stemId }, activeAddress);
      }
    } catch (err: any) {
      if (scope !== scopeRef.current) return;
      useDawStore.setState(state => ({ operations: state.operations.filter(item => item.id !== operation) }));
      toast.error(err.message || 'Failed to process audio');
    }
  };

  const handleRunOriginalityCheck = useCallback(
    async (scope: Scope) => {
      const st = useDawStore.getState();
      const masterTrack = st.tracks.find((t) => t.id === 'master');
      const activeOverlayIds = st.tracks
        .filter((t) => {
          if (t.id === 'master') return false;
          if (t.mounted === false || t.muted || t.mixer?.muted) return false;
          const hasClips = t.clips.length > 0;
          const hasSynth =
            (t.type === 'pianoroll' && Boolean(t.pianoRollNotes?.length)) ||
            (t.type === 'sequencer' && Boolean(t.sequencerVoices?.some((v) => !v.muted && v.steps?.some(Boolean)))) ||
            (t.type === 'strudel' && Boolean(t.strudelCode?.trim()));
          return hasClips || hasSynth;
        })
        .map((t) => t.id);

      const hasUnmergedEdits =
        isMasterLocallyModified({
          tracks: st.tracks,
          sectionEdits: st.sectionEdits,
          duration: st.duration,
        }) ||
        activeOverlayIds.length > 0 ||
        st.originals.length > 0;

      if (!hasUnmergedEdits) {
        return checkState.run({ songId: song.id, scope });
      }

      const masterMuted = Boolean(masterTrack?.muted || masterTrack?.mixer?.muted);
      const renderIds = masterMuted ? activeOverlayIds : ['master', ...activeOverlayIds];
      if (renderIds.length === 0) {
        return checkState.run({ songId: song.id, scope });
      }

      const renderDuration = Math.max(
        st.duration || song.duration || 0,
        ...st.tracks
          .filter((t) => renderIds.includes(t.id))
          .flatMap((t) => t.clips.map((c) => c.startTime + c.duration)),
      );

      setIsRenderingCheckAudio(true);
      try {
        const compositeAudio = await dawEngine.render(renderIds, renderDuration, true);
        const form = new FormData();
        form.append('file', compositeAudio, 'arrangement-check.wav');
        const upload = await api.fetch(`/api/editing/source?songId=${encodeURIComponent(song.id)}`, {
          method: 'POST',
          body: form,
        });
        const uploaded = await upload.json().catch(() => null);
        if (!upload.ok || !uploaded?.url) {
          throw new Error(uploaded?.error || 'Could not upload rendered arrangement');
        }
        return await checkState.run({ songId: song.id, scope, sourceUrl: uploaded.url });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not prepare arrangement for check');
        return null;
      } finally {
        setIsRenderingCheckAudio(false);
      }
    },
    [song.id, song.duration, checkState],
  );

  const handleSeekFromReport = useCallback(
    (start: number, end: number) => {
      const st = useDawStore.getState();
      const totalDur = Math.max(1, st.duration > 0 ? st.duration : song.duration || 60);
      const clampedStart = Math.max(0, Math.min(totalDur, start));
      const clampedEnd = Math.max(clampedStart + 0.1, Math.min(totalDur, end));
      dawEngine.seek(clampedStart);
      setPlayhead(clampedStart, true);
      setSelection({
        start: Number(clampedStart.toFixed(3)),
        end: Number(clampedEnd.toFixed(3)),
      });
    },
    [song.duration, setPlayhead, setSelection],
  );

  const handleSelectTrack = useCallback((trackId: string) => {
    setSelectedTrackId(trackId);

    if (trackId === 'master') return;

    const currentTakes = useDawStore.getState().takes;
    const selectedTake = currentTakes.find((t) => t.id === trackId);
    if (selectedTake && selectedTake.url) {
      const mounted = useDawStore.getState().tracks.find(track => track.id === trackId && track.id === track.activeTakeId);
      const region = mounted?.clips.length ? { start: Math.min(...mounted.clips.map(clip => clip.startTime)), end: Math.max(...mounted.clips.map(clip => clip.startTime + clip.duration)) } : interval(selectedTake, useDawStore.getState().duration);
      if (region && (!useDawStore.getState().selection || useDawStore.getState().selection!.start < region.start || useDawStore.getState().selection!.end > region.end)) setSelection(region);
      return;
    }

  }, [setSelectedTrackId, setSelection]);

  return (
    <div className={`editor-container ${className}`} data-mobile-focus={mobileFocus}>
      {/* Row 1: Top Workstation Bar — [BACK-ARROW] | [TITLE-SECTION] | [CONTROLLERS] | [SESSION+PROFILE] */}
      <div className="editor-header-bar">
        <div className="editor-header-left">
          <Tooltip title="Return to your Page" description="Exit workstation and return to your tracks">
            <Button data-guide="editor.back" variant="ghost" size="sm" onClick={onBack} className="editor-back-btn" aria-label="Return to Workspace">
              <ArrowLeft size={14} /> <span className="editor-btn-label">WORKSPACE</span>
            </Button>
          </Tooltip>
          <div className="editor-header-text">
            <div className="editor-title-row">
              <Glitch text={song.title} className="editor-track-title" />
            </div>
            <div className="editor-track-sub">
              <span>{tracks.length} TRACKS</span>
              <span>•</span>
              <span>{takes.length} TAKES</span>
              <span>•</span>
              <EditorBpmControl
                bpm={bpm}
                min={editing?.parameters?.bpm?.min ?? 40}
                max={editing?.parameters?.bpm?.max ?? 240}
                onChange={(v) => {
                  setBpm(v);
                  dawEngine.setBpm(v);
                }}
              />
              {activeOpCount > 0 && (
                <>
                  <span>•</span>
                  <Badge variant="secondary">
                    {activeOpCount > 1
                      ? `${activeOpCount} TASKS`
                      : `PROCESSING ${progress === undefined ? '' : `${progress}%`}`}
                  </Badge>
                </>
              )}
            </div>
          </div>
        </div>

        <EditorTransportDeck
          fallbackDuration={song.duration}
          onTogglePlay={handleTogglePlay}
          onStop={handleStop}
          onReturnToZero={handleReturnToZero}
          onToggleLoop={handleToggleLoop}
        />

        <div className="editor-header-actions">
          <Tooltip title="Keyboard Shortcuts" description="View all DAW shortcuts" shortcut="?">
            <button
              type="button"
              className="editor-transport-btn editor-shortcuts-btn"
              onClick={() => setIsShortcutsOpen(true)}
              aria-label="Keyboard shortcuts"
            >
              <Keyboard size={13} />
            </button>
          </Tooltip>
          <Session />
          <AccountChip />
        </div>
      </div>

      {/* Rows 2 & 3: Selected Lane (with Embedded Master Horizon) + Middle Split (Stems Matrix | Manual Toolbox) */}
      <div className="editor-board-wrapper">
        <Board
          song={song}
          selectedTrackId={selectedTrackId}
          onSelectTrack={handleSelectTrack}
          onAddTrack={handleAddTrack}
          onOpenTool={(tool, studioTask) => {
            if (tool === 'studio') {
              if (studioTask) setTask(studioTask);
              setMobileFocus('studio');
            } else {
              setActiveTool(tool as ManualToolTab);
              setMobileFocus('toolbox');
              setToolboxRevision((v) => v + 1);
            }
          }}
          onIsolateStems={() => handleIsolateStems()}
          isSeparating={isSeparating}
          onEditSection={handleEditSection}
          lyrics={lyrics}
          onLyricsChange={setLyrics}
          vocalLanguage={vocalLanguage}
          onVocalLanguageChange={setVocalLanguage}
          languages={options.data?.generation?.languages}
          hasExistingLyrics={hasExistingLyrics}
          isTranscribingLyrics={isTranscribingLyrics}
          onExtractLyrics={handleExtractLyrics}
          lyricsAlignment={lyricsAlignment}
          isAligningLyrics={isAligningLyrics}
          onAlignLyrics={handleAlignLyrics}
          task={task}
          instrument={instrument}
          reveal={toolboxRevision}
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onOpenCheckModal={checkState.isEnabled ? () => setIsCheckModalOpen(true) : undefined}
          checkRisk={checkState.check?.status === 'ready' ? checkState.check.risk : null}
          isCheckingOriginality={checkState.isChecking || isRenderingCheckAudio}
          onOpenCommitModal={() => setIsCommitModalOpen(true)}
          toolboxSlot={
            <Toolbox
              activeTool={activeTool}
              onSelectTool={(tool) => {
                if (tool && tool !== 'studio') {
                  setActiveTool(tool);
                }
                setMobileFocus('toolbox');
              }}
              selectedTrackId={selectedTrackId}
              onSelectTrack={handleSelectTrack}
              onMobileFocus={() => setMobileFocus('toolbox')}
            />
          }
        />
      </div>

      {/* Row 4: Bottom Split — Standalone AI Studio ([SELECTED AI] | [AI ICON x 6]) */}
      <div className="editor-studio-wrapper">
        <Studio
          options={editing}
          optionsError={options.error?.message}
          languages={options.data?.generation?.languages}
          parameters={parameters}
          onParametersChange={setParameters}
          task={task}
          onSelectTask={(nextTask) => {
            userSelectedQualityRef.current = false;
            setTask(nextTask);
            setMobileFocus('studio');
          }}
          prompt={prompt}
          onPromptChange={setPrompt}
          lyrics={lyrics}
          onLyricsChange={setLyrics}
          vocalLanguage={vocalLanguage}
          onVocalLanguageChange={setVocalLanguage}
          hasExistingLyrics={hasExistingLyrics}
          isTranscribingLyrics={isTranscribingLyrics}
          onExtractLyrics={handleExtractLyrics}
          lyricsAlignment={lyricsAlignment}
          isAligningLyrics={isAligningLyrics}
          onAlignLyrics={handleAlignLyrics}
          selectedQuality={selectedQuality}
          onQualityChange={(q) => { userSelectedQualityRef.current = true; setSelectedQuality(q); }}
          editMode={editMode}
          onEditModeChange={setEditMode}
          editStrength={editStrength}
          onEditStrengthChange={setEditStrength}
          instrument={instrument}
          onInstrumentChange={setInstrument}
          remixStrength={remixStrength}
          onRemixStrengthChange={setRemixStrength}
          remixMode={remixMode}
          onRemixModeChange={setRemixMode}
          targetDuration={targetDuration}
          onTargetDurationChange={setTargetDuration}
          stemType={stemType}
          onStemTypeChange={setStemType}
          onExecute={() => handleApplyEdit()}
          processing={activeOpCount > 0}
          progress={progress}
          selectedTrackId={selectedTrackId}
          onClearSelection={() => setSelection(null)}
          isFocusedMobile={mobileFocus === 'studio'}
          onFocusMobile={() => setMobileFocus('studio')}
        />
      </div>

      {/* Keyboard Shortcuts Reference Modal */}
      <Modal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
        title="KEYBOARD SHORTCUTS"
        size="md"
      >
        <div className="editor-shortcuts-sheet">
          {getDawShortcutGroups().map((group) => (
            <div key={group.title} className="editor-shortcuts-group">
              <div className="editor-shortcuts-group-title">{group.title}</div>
              <div className="editor-shortcuts-list">
                {group.items.map((item) => (
                  <div key={item.keys} className="editor-shortcuts-row">
                    <span className="editor-shortcuts-label">{item.label}</span>
                    <kbd className="editor-shortcuts-kbd">{item.keys}</kbd>
                  </div>
                ))}
              </div>
            </div>
          ))}
          <div className="modal-footer-row">
            <Button size="sm" variant="primary" onClick={() => setIsShortcutsOpen(false)}>
              DONE
            </Button>
          </div>
        </div>
      </Modal>

      {/* Commit Snapshot Modal Dialog */}
      <Modal
        guideOwner="commit" guideAnchor="history.snapshot-note" guideDraft
        isOpen={isCommitModalOpen}
        onClose={() => setIsCommitModalOpen(false)}
        title="COMMIT"
        size="sm"
      >
        <div className="editor-modal-body">
          <textarea
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleCreateCommit();
              }
            }}
            placeholder="Enter snapshot description (e.g., Added vocal harmony and bassline)..."
            rows={3}
            className="editor-modal-textarea"
          />
          <div className="modal-footer-row editor-modal-actions">
            <Button size="sm" variant="ghost" onClick={() => setIsCommitModalOpen(false)}>
              CANCEL
            </Button>
            <Button size="sm" variant="primary" onClick={handleCreateCommit}>
              SAVE ({shortcutLabel('S')})
            </Button>
          </div>
        </div>
      </Modal>

      {/* Similarity Report Modal */}
      <Report
        isOpen={isCheckModalOpen}
        onClose={() => setIsCheckModalOpen(false)}
        song={song}
        audioUrl={tracks.find((t) => t.id === 'master')?.clips[0]?.url ?? song.url}
        duration={duration > 0 ? duration : song.duration}
        dirty={
          isMasterLocallyModified({
            tracks,
            sectionEdits: useDawStore.getState().sectionEdits,
            duration,
          }) ||
          tracks.some((t) => t.id !== 'master' && t.mounted !== false && !t.muted && !t.mixer?.muted && (t.clips.length > 0 || Boolean(t.pianoRollNotes?.length) || Boolean(t.strudelCode?.trim()))) ||
          useDawStore.getState().originals.length > 0
        }
        busy={isRenderingCheckAudio}
        onRun={handleRunOriginalityCheck}
        onSeek={handleSeekFromReport}
      />
    </div>
  );
};
