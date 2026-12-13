import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Song } from '@/lib/schema';
import { Deck, type DeckVisualState, type TimelineSlot } from '@/lib/video/deck';
import type { Score, Section, Shot, Wip } from '@/lib/video/types';
import type { CenterView, MobilePane, RailTab } from './meta';

interface PlaybackOptions {
  song: Song;
  score: Score | null;
  wip: Wip | null;
  sections: Section[];
  shots: Shot[];
  hasPlan: boolean;
  readyCount: number;
  masterVideoUrl: string | null;
  busyShotIds: Set<string>;
  isPlanningFresh: boolean;
  centerView: CenterView;
  railTab: RailTab;
  mobilePane: MobilePane;
  isTabletViewport: boolean;
  loadError: string | null;
  cinemaOpen: boolean;
  setCinemaOpen: (open: boolean) => void;
  toggleShortcuts: () => void;
  focusPane: (pane: MobilePane) => void;
  onSplitShot: (shot: Shot, playheadSec: number) => void;
  onCancelFrameEdit?: () => boolean;
}

export function usePlayback(opts: PlaybackOptions) {
  const {
    song,
    score,
    wip,
    sections,
    shots,
    hasPlan,
    readyCount,
    masterVideoUrl,
    busyShotIds,
    isPlanningFresh,
    centerView,
    railTab,
    mobilePane,
    isTabletViewport,
    loadError,
    cinemaOpen,
    setCinemaOpen,
    toggleShortcuts,
    focusPane,
    onSplitShot,
    onCancelFrameEdit,
  } = opts;

  const [stageView, setStageView] = useState<'full' | 'shot'>('full');
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(null);
  const [selectedShotId, setSelectedShotId] = useState<string | null>(null);
  const selectedSectionIdRef = useRef<string | null>(selectedSectionId);
  selectedSectionIdRef.current = selectedSectionId;
  const selectedShotIdRef = useRef<string | null>(selectedShotId);
  selectedShotIdRef.current = selectedShotId;
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const [displayTime, setDisplayTime] = useState(0);
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [deckVisual, setDeckVisual] = useState<DeckVisualState>({
    activeShotId: null,
    activeSectionId: null,
    hasVideo: false,
  });

  const deckRef = useRef<Deck | null>(null);
  const slotARef = useRef<HTMLVideoElement | null>(null);
  const slotBRef = useRef<HTMLVideoElement | null>(null);
  const cinemaSlotARef = useRef<HTMLVideoElement | null>(null);
  const cinemaSlotBRef = useRef<HTMLVideoElement | null>(null);
  const cinemaShellRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const railPlayheadRef = useRef<HTMLDivElement | null>(null);
  const cinemaPlayheadRef = useRef<HTMLDivElement | null>(null);
  const timeSecRef = useRef(0);
  const lastUiTimeRef = useRef(0);

  const durationSec = score?.durationSec || song.duration || 0;
  const durationSecRef = useRef(durationSec);
  durationSecRef.current = durationSec;

  const syncPlayheads = useCallback((sec: number, dur = durationSecRef.current) => {
    if (dur <= 0) return;
    const pct = `${Math.max(0, Math.min(100, (sec / dur) * 100))}%`;
    if (playheadRef.current) playheadRef.current.style.left = pct;
    if (railPlayheadRef.current) railPlayheadRef.current.style.left = pct;
    if (cinemaPlayheadRef.current) cinemaPlayheadRef.current.style.left = pct;
  }, []);

  const selectedShot = useMemo<Shot | null>(() => {
    if (!shots.length) return null;
    return shots.find((s) => s.id === selectedShotId) ?? shots[0];
  }, [shots, selectedShotId]);

  const selectedSection = useMemo<Section | null>(() => {
    if (!sections.length) return null;
    if (selectedSectionId) {
      const exact = sections.find((s) => s.id === selectedSectionId);
      if (exact) return exact;
    }
    if (selectedShot) {
      const byShot = sections.find((s) => s.id === selectedShot.sectionId);
      if (byShot) return byShot;
    }
    return sections[0];
  }, [sections, selectedSectionId, selectedShot]);

  const stageShot = useMemo<Shot | null>(() => {
    if (playing && stageView === 'full' && deckVisual.activeShotId) {
      return shots.find((s) => s.id === deckVisual.activeShotId) ?? selectedShot;
    }
    return selectedShot;
  }, [playing, stageView, deckVisual.activeShotId, shots, selectedShot]);

  const stageSection = useMemo<Section | null>(() => {
    if (stageShot) {
      return sections.find((s) => s.id === stageShot.sectionId) ?? selectedSection;
    }
    return selectedSection;
  }, [stageShot, sections, selectedSection]);

  const timelineSlots = useMemo<TimelineSlot[]>(
    () =>
      shots.map((s) => ({
        id: s.id,
        sectionId: s.sectionId,
        startSec: s.startSec,
        endSec: s.endSec,
        clipUrl: s.clipUrl ?? null,
        trimInSec: s.chainedFromPrev ? 0 : (s.trimInSec ?? 0),
        syncNudgeMs: s.chainedFromPrev ? 0 : (s.syncNudgeMs ?? 0),
        startFrameUrl: s.startFrame?.url ?? null,
        status: s.status,
        transition: s.transition,
        chainedFromPrev: s.chainedFromPrev,
        lipSync: s.lipSync,
      })),
    [shots],
  );

  const hasExpandableVisual = Boolean(masterVideoUrl || readyCount > 0 || stageShot?.startFrame?.url);

  const hydrateSelection = useCallback((sectionId: string | null, shotId: string | null, replace: boolean) => {
    if (replace) {
      setSelectedSectionId(sectionId);
      setSelectedShotId(shotId);
    } else {
      if (sectionId) setSelectedSectionId((prev) => prev ?? sectionId);
      if (shotId) setSelectedShotId((prev) => prev ?? shotId);
    }
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedSectionId(null);
    setSelectedShotId(null);
  }, []);

  // Keep selectedSection & selectedShot valid when plan updates
  useEffect(() => {
    if (!sections.length) return;
    if (!selectedSectionId || !sections.some((s) => s.id === selectedSectionId)) {
      setSelectedSectionId(sections[0].id);
    }
  }, [sections, selectedSectionId]);

  useEffect(() => {
    if (!shots.length) return;
    if (!selectedShotId || !shots.some((s) => s.id === selectedShotId)) {
      setSelectedShotId(shots[0].id);
    }
  }, [shots, selectedShotId]);

  // Isolated Deck double-buffered audio/video synchronizer (60fps direct DOM playhead mutations off React state)
  useEffect(() => {
    if (!song.url) return;
    const deck = new Deck(
      song.url,
      (t, isNowPlaying) => {
        timeSecRef.current = t;
        setPlaying(isNowPlaying);
        syncPlayheads(t);
        const now = performance.now();
        if (now - lastUiTimeRef.current >= 90 || !isNowPlaying) {
          lastUiTimeRef.current = now;
          setDisplayTime(t);
        }
      },
      (visual) => {
        setDeckVisual(visual);
      },
    );
    deckRef.current = deck;
    return () => {
      deck.dispose();
      deckRef.current = null;
    };
  }, [song.url, syncPlayheads]);

  useEffect(() => {
    deckRef.current?.setLoop(loop);
  }, [song.url, loop]);

  const lockedShotId = stageView === 'shot' ? (selectedShot?.id ?? null) : null;
  useEffect(() => {
    const deck = deckRef.current;
    if (!deck) return;
    const useMaster = stageView === 'full' && Boolean(masterVideoUrl);
    deck.setSource({
      mode: useMaster ? 'master' : 'timeline',
      masterUrl: masterVideoUrl,
      timeline: timelineSlots,
      lockedShotId,
    });
  }, [song.url, stageView, masterVideoUrl, timelineSlots, lockedShotId]);

  const hasWip = Boolean(wip);
  useEffect(() => {
    const deck = deckRef.current;
    if (!deck) return;
    const playerVisible = centerView === 'player' && (!isTabletViewport || mobilePane === 'player');
    if (cinemaOpen) {
      deck.bindSlots(cinemaSlotARef.current, cinemaSlotBRef.current);
    } else if (playerVisible) {
      deck.bindSlots(slotARef.current, slotBRef.current);
    } else {
      deck.bindSlots(null, null);
    }
  }, [song.url, cinemaOpen, centerView, isTabletViewport, mobilePane, loadError, hasPlan, hasWip]);

  useEffect(() => {
    syncPlayheads(timeSecRef.current, durationSec);
  }, [durationSec, hasPlan, centerView, mobilePane, cinemaOpen, syncPlayheads]);

  useEffect(() => {
    if (!playing || stageView !== 'full') return;
    if (deckVisual.activeSectionId) {
      setSelectedSectionId((prev) => (prev === deckVisual.activeSectionId ? prev : deckVisual.activeSectionId));
    }
    if (deckVisual.activeShotId && railTab !== 'shot') {
      setSelectedShotId((prev) => (prev === deckVisual.activeShotId ? prev : deckVisual.activeShotId));
    }
  }, [playing, stageView, deckVisual.activeSectionId, deckVisual.activeShotId, railTab]);

  useEffect(() => {
    if (!cinemaOpen && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    }
  }, [cinemaOpen]);

  useEffect(() => {
    const onFs = () => setIsNativeFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const toggleNativeFullscreen = useCallback(async () => {
    const el = cinemaShellRef.current;
    if (!el) return;
    try {
      if (!document.fullscreenElement) {
        await el.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Browser declined fullscreen; cinema dialog still fills viewport
    }
  }, []);

  const togglePlay = useCallback(() => {
    const deck = deckRef.current;
    if (!deck) return;
    if (deck.isPlaying()) deck.pause();
    else void deck.play();
  }, []);

  const stop = useCallback(() => {
    const deck = deckRef.current;
    if (!deck) return;
    deck.stop();
    const t = deck.getTime();
    timeSecRef.current = t;
    setDisplayTime(t);
    syncPlayheads(t);
  }, [syncPlayheads]);

  const returnToZero = useCallback(() => {
    const deck = deckRef.current;
    if (!deck) return;
    deck.seek(0);
    timeSecRef.current = 0;
    setDisplayTime(0);
    if (playheadRef.current) playheadRef.current.style.left = '0%';
    if (railPlayheadRef.current) railPlayheadRef.current.style.left = '0%';
    if (cinemaPlayheadRef.current) cinemaPlayheadRef.current.style.left = '0%';
  }, []);

  const toggleLoop = useCallback(() => {
    setLoop((prev) => {
      const next = !prev;
      deckRef.current?.setLoop(next);
      return next;
    });
  }, []);

  const seekTo = useCallback(
    (sec: number) => {
      const deck = deckRef.current;
      if (!deck) return;
      const clamped = Math.max(0, Math.min(durationSec || sec, sec));
      deck.seek(clamped);
      timeSecRef.current = clamped;
      setDisplayTime(clamped);
      syncPlayheads(clamped, durationSec);
    },
    [durationSec, syncPlayheads],
  );

  const scrubSeek = useCallback(
    (sec: number) => {
      seekTo(sec);
      const matchingSec = sections.find((s) => sec >= s.startSec && sec < s.endSec);
      if (matchingSec) {
        if (matchingSec.id !== selectedSectionIdRef.current) {
          selectedSectionIdRef.current = matchingSec.id;
          setSelectedSectionId((prev) => (prev === matchingSec.id ? prev : matchingSec.id));
        }
        const matchingShot = matchingSec.shots.find((sh) => sec >= sh.startSec && sec < sh.endSec);
        if (matchingShot && matchingShot.id !== selectedShotIdRef.current) {
          selectedShotIdRef.current = matchingShot.id;
          setSelectedShotId((prev) => (prev === matchingShot.id ? prev : matchingShot.id));
        }
      }
    },
    [seekTo, sections],
  );

  const selectSection = useCallback(
    (sec: Section, jumpAudio = true) => {
      setSelectedSectionId(sec.id);
      if (sec.shots[0]) setSelectedShotId(sec.shots[0].id);
      if (jumpAudio) seekTo(sec.startSec);
    },
    [seekTo],
  );

  const selectShot = useCallback(
    (shot: Shot, openInspector = false) => {
      setSelectedSectionId(shot.sectionId);
      setSelectedShotId(shot.id);
      seekTo(shot.startSec);
      if (openInspector) {
        focusPane('shot');
      }
    },
    [seekTo, focusPane],
  );

  // NLE Keyboard Shortcuts: Space, 0, L, F, ArrowLeft/ArrowRight, S, Esc, ?
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (target?.closest('[role="menu"], [role="listbox"], [data-guide-navigation]')) return;

      const hasBlockingModal = Array.from(
        document.querySelectorAll('.modal-overlay:not([aria-hidden="true"])'),
      ).some((el) => !el.querySelector('.video-cinema-modal'));
      if (hasBlockingModal) return;

      if (e.key === '?' && !cinemaOpen) {
        e.preventDefault();
        toggleShortcuts();
      } else if (e.code === 'Space') {
        if (tag === 'A' || target?.getAttribute('role') === 'tab') return;
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'Digit0' && !e.shiftKey) {
        e.preventDefault();
        returnToZero();
      } else if (e.code === 'KeyL') {
        e.preventDefault();
        toggleLoop();
      } else if (e.code === 'KeyF') {
        if (cinemaOpen) {
          e.preventDefault();
          void toggleNativeFullscreen();
        } else if (hasExpandableVisual) {
          e.preventDefault();
          setCinemaOpen(true);
        }
      } else if (e.code === 'ArrowLeft' && shots.length > 0 && selectedShot) {
        if (target?.getAttribute('role') === 'slider') return;
        e.preventDefault();
        const idx = shots.findIndex((s) => s.id === selectedShot.id);
        if (idx > 0) selectShot(shots[idx - 1]);
      } else if (e.code === 'ArrowRight' && shots.length > 0 && selectedShot) {
        if (target?.getAttribute('role') === 'slider') return;
        e.preventDefault();
        const idx = shots.findIndex((s) => s.id === selectedShot.id);
        if (idx >= 0 && idx + 1 < shots.length) selectShot(shots[idx + 1]);
      } else if (
        e.code === 'KeyS' &&
        !cinemaOpen &&
        selectedShot &&
        !busyShotIds.has(selectedShot.id) &&
        !isPlanningFresh
      ) {
        e.preventDefault();
        onSplitShot(selectedShot, timeSecRef.current);
      } else if (e.key === 'Escape' && !cinemaOpen && onCancelFrameEdit?.()) {
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    cinemaOpen,
    setCinemaOpen,
    toggleShortcuts,
    hasExpandableVisual,
    togglePlay,
    returnToZero,
    toggleLoop,
    toggleNativeFullscreen,
    shots,
    selectedShot,
    selectShot,
    busyShotIds,
    isPlanningFresh,
    onSplitShot,
    onCancelFrameEdit,
  ]);

  return {
    durationSec,
    playing,
    loop,
    displayTime,
    timeSecRef,
    deckVisual,
    stageView,
    setStageView,
    selectedSectionId,
    selectedShotId,
    selectedSection,
    selectedShot,
    stageShot,
    stageSection,
    hasExpandableVisual,
    isNativeFullscreen,
    toggleNativeFullscreen,
    slotARef,
    slotBRef,
    cinemaSlotARef,
    cinemaSlotBRef,
    cinemaShellRef,
    playheadRef,
    railPlayheadRef,
    cinemaPlayheadRef,
    hydrateSelection,
    clearSelection,
    togglePlay,
    stop,
    returnToZero,
    toggleLoop,
    seekTo,
    scrubSeek,
    selectSection,
    selectShot,
  };
}
