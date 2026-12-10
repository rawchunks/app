import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Repeat } from 'lucide-react';
import { toast } from 'sonner';
import { Tooltip } from '@/components/ui/tooltip';
import { useSize } from '@/hooks/use-viewport';
import { getDecodedAudioBuffer } from '@/lib/audio/fetch';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { detectKeyAndChords, detectTempoAndBeats } from '@/lib/daw/neural';
import {
  attachChordsToSections,
  computeRulerTicks,
  layoutRulerPills,
  type RulerPillLayout,
} from '@/lib/daw/render/grid';
import {
  beatToSeconds,
  formatTimecode,
  secondsToBeat,
} from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';
import type { Marker, MeterNode, TempoNode } from '@/lib/daw/types';

export interface BoardPlayheadLineProps {
  totalDuration: number;
  viewStart?: number;
  viewEnd?: number;
  showCap?: boolean;
}

export const BoardPlayheadLine: React.FC<BoardPlayheadLineProps> = ({
  totalDuration,
  viewStart = 0,
  viewEnd,
  showCap = false,
}) => {
  const lineRef = useRef<HTMLDivElement>(null);
  const safeEnd = viewEnd && viewEnd > viewStart ? viewEnd : Math.max(totalDuration, 1);
  const span = Math.max(0.01, safeEnd - viewStart);

  const calcPct = (playhead: number) => ((playhead - viewStart) / span) * 100;
  const initialPct = Math.max(0, Math.min(100, calcPct(useDawStore.getState().playhead)));

  useEffect(() => {
    const updateLine = (playhead: number) => {
      const el = lineRef.current;
      if (!el) return;
      const pct = ((playhead - viewStart) / span) * 100;
      if (pct < -1 || pct > 101) {
        el.style.opacity = '0';
      } else {
        el.style.opacity = '1';
        el.style.setProperty('--pos-pct', `${Math.max(0, Math.min(100, pct))}%`);
      }
    };
    updateLine(useDawStore.getState().playhead);
    const unsubHost = dspHost.subscribeTime(updateLine);
    const unsubStore = useDawStore.subscribe((state, prev) => {
      if (state.playhead !== prev.playhead) {
        updateLine(state.playhead);
      }
    });
    return () => {
      unsubHost();
      unsubStore();
    };
  }, [viewStart, span]);

  return (
    <div
      ref={lineRef}
      className="board-playhead-line c1-playhead-line"
      style={{ '--pos-pct': `${initialPct}%` } as React.CSSProperties}
    >
      {showCap && <div className="board-playhead-cap c1-playhead-cap" />}
    </div>
  );
};

export interface TrackMeterProps {
  trackId: string;
  stereo?: boolean;
  className?: string;
}

function peakToPercent(peak: number): number {
  if (!(peak > 1e-5)) return 0;
  const db = 20 * Math.log10(peak);
  return Math.max(0, Math.min(100, ((db + 48) / 48) * 100));
}

export const TrackMeter: React.FC<TrackMeterProps> = ({
  trackId,
  stereo = true,
  className = '',
}) => {
  const leftRef = useRef<HTMLDivElement | null>(null);
  const rightRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let holdL = 0;
    let holdR = 0;
    let prevClipL = '100.0';
    let prevClipR = '100.0';
    const unsub = dspHost.subscribeTelemetry((frame) => {
      let rawL = 0;
      let rawR = 0;
      if (trackId === 'master') {
        rawL = frame.leftPeak;
        rawR = frame.rightPeak;
      } else {
        const tm = frame.trackMeters[trackId];
        if (tm) {
          rawL = tm.left;
          rawR = tm.right;
        }
      }
      const pctL = peakToPercent(rawL);
      const pctR = peakToPercent(rawR);
      holdL = pctL >= holdL ? pctL : Math.max(0, holdL * 0.86);
      holdR = pctR >= holdR ? pctR : Math.max(0, holdR * 0.86);
      if (holdL < 0.05) holdL = 0;
      if (holdR < 0.05) holdR = 0;

      const clipL = (100 - holdL).toFixed(1);
      const clipR = (100 - holdR).toFixed(1);
      if (leftRef.current && clipL !== prevClipL) {
        prevClipL = clipL;
        leftRef.current.style.clipPath = `inset(0 ${clipL}% 0 0)`;
      }
      if (rightRef.current && clipR !== prevClipR) {
        prevClipR = clipR;
        rightRef.current.style.clipPath = `inset(0 ${clipR}% 0 0)`;
      }
    });
    return unsub;
  }, [trackId]);

  return (
    <div className={`c1-h-meter-pair ${className}`.trim()} aria-hidden="true">
      <div className="c1-h-meter-bar">
        <div ref={leftRef} className="c1-h-meter-fill" />
      </div>
      {stereo && (
        <div className="c1-h-meter-bar">
          <div ref={rightRef} className="c1-h-meter-fill" />
        </div>
      )}
    </div>
  );
};

export interface BoardRulerProps {
  totalDuration: number;
  viewStart?: number;
  viewEnd?: number;
  zoomFactor?: number;
  laneWidth: number;
  selectedTrackId: string;
  laneTrackIds: readonly string[];
  isSingleTrack?: boolean;
  stemCount?: number;
}

type GlobalLane = 'tempo' | 'chords' | 'markers';
type RulerMarker = Marker;

const METER_PRESETS: ReadonlyArray<[number, number]> = [
  [4, 4],
  [3, 4],
  [6, 8],
  [5, 4],
];

const SECTION_KIND_MAP: Readonly<Record<string, 'chorus' | 'bridge'>> = {
  chorus: 'chorus',
  'pre-chorus': 'chorus',
  prechorus: 'chorus',
  hook: 'chorus',
  drop: 'chorus',
  bridge: 'bridge',
  outro: 'bridge',
  coda: 'bridge',
};

function isAsciiDigits(value: string): boolean {
  if (!value) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function classifySectionKind(label: string): 'chorus' | 'bridge' | 'default' {
  const parts = label.trim().toLowerCase().split(' ').filter(Boolean);
  if (parts.length > 1 && isAsciiDigits(parts[parts.length - 1])) {
    parts.pop();
  }
  return SECTION_KIND_MAP[parts.join(' ')] ?? 'default';
}

function formatMusicalBarTick(
  timeSec: number,
  bpm: number,
  timeSignature: [number, number],
  tempoMap?: readonly TempoNode[],
): string {
  const beatsPerBar = Math.max(1, timeSignature[0] || 4);
  const denScale = Math.max(1, timeSignature[1] || 4) / 4;
  const quarterBeats = secondsToBeat(timeSec, tempoMap, bpm);
  const totalBeats = Math.max(0, quarterBeats * denScale);
  const bar = Math.floor(totalBeats / beatsPerBar) + 1;
  const beatInBar = totalBeats - (bar - 1) * beatsPerBar;
  const beat = Math.floor(beatInBar) + 1;
  const ticks = Math.round((beatInBar - Math.floor(beatInBar)) * 480) % 480;
  return `${bar}.${beat}:${String(ticks).padStart(3, '0')}`;
}

export const BoardRuler: React.FC<BoardRulerProps> = ({
  totalDuration,
  viewStart = 0,
  viewEnd,
  zoomFactor = 1,
  laneWidth,
  selectedTrackId,
  laneTrackIds,
  isSingleTrack = true,
  stemCount = 1,
}) => {
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const loop = useDawStore((s) => s.loop);
  const loopStart = useDawStore((s) => s.loopStart);
  const loopEnd = useDawStore((s) => s.loopEnd);
  const selection = useDawStore((s) => s.selection);
  const songScore = useDawStore((s) => s.songScore);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setSelection = useDawStore((s) => s.setSelection);
  const setLoop = useDawStore((s) => s.setLoop);
  const setLoopRange = useDawStore((s) => s.setLoopRange);
  const tempoNodes = useDawStore((s) => s.tempoMap);
  const meterNodes = useDawStore((s) => s.meterMap);
  const customMarkers = useDawStore((s) => s.markers);
  const setTempoMap = useDawStore((s) => s.setTempoMap);
  const setMeterMap = useDawStore((s) => s.setMeterMap);
  const addMarker = useDawStore((s) => s.addMarker);
  const removeMarker = useDawStore((s) => s.removeMarker);

  const [activeGlobalLane, setActiveGlobalLane] = useState<GlobalLane | null>(null);
  const [analyzingKind, setAnalyzingKind] = useState<'tempo' | 'chords' | null>(null);

  const stripsRef = useRef<HTMLDivElement | null>(null);
  const gutterClockRef = useRef<HTMLSpanElement | null>(null);
  const isScrubbingRef = useRef(false);
  const scrubMovedRef = useRef(false);
  const scrubStartXRef = useRef(0);
  const loopDragRef = useRef<{ edge: 'start' | 'end'; startSec: number; endSec: number } | null>(null);
  const { width: measuredW } = useSize(stripsRef);

  const safeEnd = viewEnd && viewEnd > viewStart ? viewEnd : Math.max(totalDuration, 1);
  const span = Math.max(0.01, safeEnd - viewStart);
  const fallbackGutter = laneWidth > 0 && laneWidth <= 768 ? (isSingleTrack ? 0 : 58) : 240;
  const effectiveW = measuredW > 0 ? measuredW : Math.max(200, laneWidth - fallbackGutter);
  const isCompact = effectiveW <= 440;

  useEffect(() => {
    const updateClock = (sec: number) => {
      if (gutterClockRef.current) {
        gutterClockRef.current.textContent = formatTimecode(sec, true);
      }
    };
    updateClock(useDawStore.getState().playhead);
    const unsubHost = dspHost.subscribeTime(updateClock);
    const unsubStore = useDawStore.subscribe((st, prev) => {
      if (st.playhead !== prev.playhead) updateClock(st.playhead);
    });
    return () => {
      unsubHost();
      unsubStore();
    };
  }, []);

  const commitTempoNodes = (next: TempoNode[]) => {
    setTempoMap(next);
  };

  const commitMeterNodes = (next: MeterNode[]) => {
    setMeterMap(next);
  };

  const handleCycleMeter = (e: React.MouseEvent) => {
    e.stopPropagation();
    const curNum = meterNodes[0]?.num ?? timeSignature[0] ?? 4;
    const curDen = meterNodes[0]?.den ?? timeSignature[1] ?? 4;
    const curIdx = METER_PRESETS.findIndex(([n, d]) => n === curNum && d === curDen);
    const [nextNum, nextDen] = METER_PRESETS[(curIdx + 1) % METER_PRESETS.length];
    const nextMeters: MeterNode[] = [
      { bar: 0, num: nextNum, den: nextDen },
      ...meterNodes.filter((m) => m.bar > 0),
    ];
    commitMeterNodes(nextMeters);
  };

  const handleAddTempoNodeAtSec = (sec: number) => {
    const beat = Math.max(0, Math.round(secondsToBeat(sec, tempoNodes, bpm)));
    const existing = tempoNodes.find((n) => Math.abs(n.beat - beat) < 0.5);
    if (existing) {
      const next = tempoNodes.map((n) =>
        n === existing ? { ...n, bpm: Math.min(240, Math.round(n.bpm + 4)) } : n,
      );
      commitTempoNodes(next);
      return;
    }
    commitTempoNodes([...tempoNodes, { beat, bpm: Math.round(bpm || 120), curve: 0 }]);
  };

  const handleNudgeTempoNode = (idx: number, delta: number) => {
    const next = tempoNodes.map((n, i) =>
      i === idx ? { ...n, bpm: Math.max(40, Math.min(240, Math.round(n.bpm + delta))) } : n,
    );
    commitTempoNodes(next);
  };

  const handleRemoveTempoNode = (idx: number) => {
    if (idx <= 0 || tempoNodes.length <= 1) return;
    commitTempoNodes(tempoNodes.filter((_, i) => i !== idx));
  };

  const resolveAnalysisBuffer = async (): Promise<AudioBuffer | null> => {
    const st = useDawStore.getState();
    const candidates = [
      st.tracks.find((t) => t.id === selectedTrackId),
      st.tracks.find((t) => t.id === 'master'),
      ...st.tracks,
    ];
    for (const tr of candidates) {
      if (!tr) continue;
      for (const c of tr.clips) {
        const cached = c.buffer ?? dawEngine.getClipAudioBuffer(tr.id, c.id);
        if (cached && cached.length > 0) return cached;
        if (c.url) {
          try {
            const decoded = await getDecodedAudioBuffer(c.url, 'high');
            if (decoded && decoded.length > 0) return decoded;
          } catch (err) {
            console.warn('[board/chrome] clip decode failed during analysis:', err);
          }
        }
      }
      if (tr.originalUrl) {
        try {
          const decoded = await getDecodedAudioBuffer(tr.originalUrl, 'high');
          if (decoded && decoded.length > 0) return decoded;
        } catch (err) {
          console.warn('[board/chrome] track audio decode failed during analysis:', err);
        }
      }
    }
    return null;
  };

  const handleAnalyzeLocalTempo = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (analyzingKind) return;
    setAnalyzingKind('tempo');
    try {
      const buf = await resolveAnalysisBuffer();
      if (!buf) {
        toast.info('Load audio on a track to analyze tempo');
        return;
      }
      const res = await detectTempoAndBeats(buf);
      const roundedBpm = Math.max(40, Math.min(240, Math.round(res.bpm)));
      const st = useDawStore.getState();
      st.setBpm(roundedBpm, 'user');
      dawEngine.setBpm(roundedBpm);
      commitTempoNodes([{ beat: 0, bpm: roundedBpm, curve: 0 }, ...tempoNodes.filter((n) => n.beat > 0)]);
      const beatsPerBar = Math.max(1, st.timeSignature?.[0] ?? 4);
      const nextBeats = res.beatsSec.map((timeSec, idx) => ({
        timeSec,
        bar: Math.floor(idx / beatsPerBar) + 1,
        beat: (idx % beatsPerBar) + 1,
        downbeat: idx % beatsPerBar === 0,
      }));
      const baseScore = st.songScore ?? {
        songId: st.songId || 'local',
        bpm: roundedBpm,
        key: '',
        timeSignature: st.timeSignature,
        durationSec: Math.max(st.duration, buf.duration),
        sections: [],
        chords: [],
        beats: [],
        words: [],
      };
      st.setSongScore({ ...baseScore, bpm: roundedBpm, beats: nextBeats });
      toast.success(`Detected ${roundedBpm} BPM · ${nextBeats.length} beats`);
    } catch (err) {
      console.warn('[board/chrome] local tempo analysis failed:', err);
      toast.error('Could not analyze tempo');
    } finally {
      setAnalyzingKind(null);
    }
  };

  const handleAnalyzeLocalChords = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (analyzingKind) return;
    setAnalyzingKind('chords');
    try {
      const buf = await resolveAnalysisBuffer();
      if (!buf) {
        toast.info('Load audio on a track to detect key and chords');
        return;
      }
      const st = useDawStore.getState();
      const existingBeats = st.songScore?.beats?.map((b) => b.timeSec);
      const res = await detectKeyAndChords(buf, existingBeats);
      const baseScore = st.songScore ?? {
        songId: st.songId || 'local',
        bpm: st.bpm,
        key: res.label,
        timeSignature: st.timeSignature,
        durationSec: Math.max(st.duration, buf.duration),
        sections: [],
        chords: [],
        beats: [],
        words: [],
      };
      st.setSongScore({
        ...baseScore,
        key: res.label,
        chords: res.chords.map((c) => ({
          chord: c.chord,
          startSec: c.startSec,
          endSec: c.endSec,
          confidence: c.confidence,
        })),
      });
      toast.success(`Detected ${res.label} · ${res.chords.length} chords`);
    } catch (err) {
      console.warn('[board/chrome] local key/chord analysis failed:', err);
      toast.error('Could not detect key and chords');
    } finally {
      setAnalyzingKind(null);
    }
  };

  const handleAddMarker = (sec?: number) => {
    const t = sec !== undefined ? sec : dspHost.getPlayhead() || useDawStore.getState().playhead || 0;
    const clamped = Number(Math.max(0, Math.min(Math.max(totalDuration, 1), t)).toFixed(2));
    addMarker({
      timeSec: clamped,
      label: `M${customMarkers.length + 1} ${formatTimecode(clamped, false)}`,
      custom: true,
    });
  };

  const ticks = useMemo(
    () =>
      computeRulerTicks({
        width: effectiveW,
        viewStart,
        viewEnd: safeEnd,
        bpm,
        timeSignature,
        tempoMap: tempoNodes,
        minMajorSpacingPx: isCompact ? 72 : 112,
      }),
    [effectiveW, viewStart, safeEnd, bpm, timeSignature, tempoNodes, isCompact],
  );

  const beatSubTicks = useMemo<number[]>(() => {
    const beatQuarterStep = 4 / Math.max(1, timeSignature[1] || 4);
    const startQuarter = secondsToBeat(viewStart, tempoNodes, bpm);
    const endQuarter = secondsToBeat(safeEnd, tempoNodes, bpm);
    const beatSpan = Math.max(0.001, (endQuarter - startQuarter) / beatQuarterStep);
    const avgPxPerBeat = effectiveW / beatSpan;
    if (!(avgPxPerBeat >= 14)) return [];
    const first = Math.ceil(startQuarter / beatQuarterStep);
    const last = Math.floor(endQuarter / beatQuarterStep);
    const out: number[] = [];
    for (let i = first; i <= last && out.length < 160; i++) {
      const t = beatToSeconds(i * beatQuarterStep, tempoNodes, bpm);
      const pct = ((t - viewStart) / span) * 100;
      if (pct > 0.4 && pct < 99.6) out.push(pct);
    }
    return out;
  }, [bpm, timeSignature, tempoNodes, span, effectiveW, viewStart, safeEnd]);

  const visibleTicks = useMemo(() => {
    if (ticks.length <= 1) return ticks;
    const last = ticks[ticks.length - 1];
    const lastPct = Math.max(0, Math.min(100, ((last.timeSec - viewStart) / span) * 100));
    if (lastPct <= 90) return ticks;
    const endX = (lastPct / 100) * effectiveW;
    const minEndClearancePx = isCompact ? 84 : 164;
    return ticks.filter((tick, idx) => {
      if (idx === ticks.length - 1) return true;
      const pct = Math.max(0, Math.min(100, ((tick.timeSec - viewStart) / span) * 100));
      const x = (pct / 100) * effectiveW;
      return endX - x >= minEndClearancePx;
    });
  }, [ticks, viewStart, span, effectiveW, isCompact]);

  const sectionPills = useMemo<RulerPillLayout[]>(() => {
    const sections = songScore?.sections ?? [];
    if (sections.length === 0) return [];
    const withChords = attachChordsToSections(sections, songScore?.chords ?? []);
    return layoutRulerPills(withChords, {
      width: effectiveW,
      viewStart,
      viewEnd: safeEnd,
      gap: isCompact ? 2 : 3,
      minPillWidth: isCompact ? 32 : 54,
      compactMode: isCompact,
    });
  }, [songScore, effectiveW, viewStart, safeEnd, isCompact]);

  const chordPills = useMemo(() => {
    const chords = songScore?.chords ?? [];
    if (chords.length === 0) return [];
    return chords
      .filter((c) => c.endSec > viewStart && c.startSec < safeEnd)
      .slice(0, 32)
      .map((c, idx) => {
        const leftPct = Math.max(0, Math.min(100, ((c.startSec - viewStart) / span) * 100));
        const rightPct = Math.max(leftPct, Math.min(100, ((c.endSec - viewStart) / span) * 100));
        return {
          id: `ch-${idx}-${c.startSec.toFixed(2)}`,
          chord: c.chord,
          startSec: c.startSec,
          endSec: c.endSec,
          leftPct,
          widthPct: Math.max(2.5, rightPct - leftPct),
        };
      });
  }, [songScore?.chords, viewStart, safeEnd, span]);

  const allMarkers = useMemo<RulerMarker[]>(() => {
    const secMarkers: RulerMarker[] = (songScore?.sections ?? []).map((s) => ({
      id: `sec-mk-${s.id}`,
      timeSec: s.startSec,
      label: s.label,
      custom: false,
    }));
    return [...secMarkers, ...customMarkers]
      .filter((m) => m.timeSec >= viewStart && m.timeSec <= safeEnd)
      .sort((a, b) => a.timeSec - b.timeSec);
  }, [songScore?.sections, customMarkers, viewStart, safeEnd]);

  const scrubAtClientX = (el: HTMLElement, clientX: number) => {
    const rect = el.getBoundingClientRect();
    const clickX = clientX - rect.left;
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, clickX / rect.width)) : 0;
    const targetTime = viewStart + ratio * span;
    dawEngine.seek(targetTime);
    setPlayhead(targetTime, true);
  };

  const clientXToTime = (clientX: number, snapBeat = true): number => {
    const host = stripsRef.current;
    if (!host) return 0;
    const rect = host.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
    let sec = Math.max(0, Math.min(Math.max(totalDuration, 1), viewStart + ratio * span));
    if (snapBeat) {
      const beatQuarterStep = 4 / Math.max(1, timeSignature[1] || 4);
      const beatIdx = Math.round(secondsToBeat(sec, tempoNodes, bpm) / beatQuarterStep);
      sec = beatToSeconds(beatIdx * beatQuarterStep, tempoNodes, bpm);
    }
    return Number(Math.max(0, Math.min(Math.max(totalDuration, 1), sec)).toFixed(3));
  };

  const handleSelectPill = (pill: RulerPillLayout, enableLoop = false) => {
    const start = Number(Math.max(0, Math.min(totalDuration, pill.startSec)).toFixed(2));
    const end = Number(Math.max(start, Math.min(totalDuration, pill.endSec)).toFixed(2));
    if (end <= start + 0.1) return;
    setSelection({ start, end });
    dawEngine.seek(start);
    setPlayhead(start, true);
    if (enableLoop || loop) {
      if (enableLoop) setLoop(true);
      setLoopRange(start, end);
      dawEngine.setLoop(true, start, end);
      if (enableLoop) {
        if (laneTrackIds.includes(selectedTrackId)) {
          dawEngine.auditionTrack(selectedTrackId, start, end);
        } else {
          void dawEngine.startTransport(false);
        }
      }
    }
  };

  const activeLoopRange = useMemo(() => {
    if (loopEnd > loopStart + 0.05) {
      return { start: loopStart, end: loopEnd };
    }
    if (selection && selection.end > selection.start + 0.05) {
      return { start: selection.start, end: selection.end };
    }
    return null;
  }, [loopStart, loopEnd, selection]);

  const loopGeom = useMemo(() => {
    if (!activeLoopRange) return null;
    const leftPct = ((activeLoopRange.start - viewStart) / span) * 100;
    const rightPct = ((activeLoopRange.end - viewStart) / span) * 100;
    if (rightPct <= 0 || leftPct >= 100) return null;
    const cLeft = Math.max(0, Math.min(100, leftPct));
    const cRight = Math.max(cLeft, Math.min(100, rightPct));
    return { leftPct: cLeft, widthPct: Math.max(0.5, cRight - cLeft) };
  }, [activeLoopRange, viewStart, span]);

  const handleLoopEdgeDown = (e: React.PointerEvent<HTMLButtonElement>, edge: 'start' | 'end') => {
    if (!activeLoopRange) return;
    e.stopPropagation();
    e.preventDefault();
    const el = e.currentTarget;
    loopDragRef.current = { edge, startSec: activeLoopRange.start, endSec: activeLoopRange.end };
    if (typeof el.setPointerCapture === 'function') {
      try {
        el.setPointerCapture(e.pointerId);
      } catch (err) {
        console.warn('[board/chrome] loop handle pointer capture skipped', err);
      }
    }
  };

  const handleLoopEdgeMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = loopDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    const t = clientXToTime(e.clientX, !e.shiftKey);
    const minSpan = 0.25;
    let nextStart = drag.startSec;
    let nextEnd = drag.endSec;
    if (drag.edge === 'start') {
      nextStart = Math.max(0, Math.min(drag.endSec - minSpan, t));
    } else {
      nextEnd = Math.min(Math.max(totalDuration, 1), Math.max(drag.startSec + minSpan, t));
    }
    drag.startSec = nextStart;
    drag.endSec = nextEnd;
    setLoopRange(nextStart, nextEnd);
    if (loop) dawEngine.setLoop(true, nextStart, nextEnd);
  };

  const handleLoopEdgeUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!loopDragRef.current) return;
    e.stopPropagation();
    loopDragRef.current = null;
    const el = e.currentTarget;
    if (typeof el.hasPointerCapture === 'function') {
      try {
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
      } catch (err) {
        console.warn('[board/chrome] loop handle pointer release skipped', err);
      }
    }
  };

  const initialPlayhead = useDawStore.getState().playhead;
  const showTicksInRuler = !isCompact && zoomFactor >= 2;

  return (
    <>
      <div className={`c1-ruler-wrap ${isSingleTrack ? 'is-single' : 'is-multi'}`}>
        <div className="c1-ruler-gutter">
          <div className="c1-ruler-gutter-top">
            <span className="c1-desktop-only">
              {timeSignature[0]}/{timeSignature[1]} · {Math.round(bpm)} BPM
            </span>
            <span className="c1-mobile-only c1-text-green">
              {isSingleTrack ? '1 TRACK' : `${stemCount} STEMS`}
            </span>
            <span ref={gutterClockRef} className="c1-ruler-clock c1-text-green">
              {formatTimecode(initialPlayhead, true)}
            </span>
          </div>
          <div className="c1-ruler-gutter-bot">
            <div className="c1-ruler-toggles" role="group" aria-label="Global ruler tracks">
              {(['tempo', 'chords', 'markers'] as const).map((lane) => {
                const active = activeGlobalLane === lane;
                const label = lane === 'tempo' ? 'TEMPO' : lane === 'chords' ? 'CHORDS' : 'MARKERS';
                return (
                  <Tooltip
                    key={lane}
                    title={`${label} Ruler Track`}
                    description={`Toggle collapsible 22px ${lane} strip`}
                  >
                    <button
                      type="button"
                      className={`c1-takes-toggle-pill ${active ? 'active' : ''}`}
                      aria-pressed={active}
                      aria-label={`Toggle ${lane} ruler track`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setActiveGlobalLane((prev) => (prev === lane ? null : lane));
                      }}
                    >
                      {label}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
            {loop ? (
              <span className="c1-text-amber c1-hide-compact-desktop">
                <Repeat size={9} />
              </span>
            ) : (
              <span className="c1-text-green c1-hide-compact-desktop">
                {isSingleTrack ? '1T' : `${stemCount}S`}
              </span>
            )}
          </div>
        </div>

        <div ref={stripsRef} className="c1-ruler-strips">
          <div
            className="c1-ruler-strip-bars"
            onClick={(e) => {
              if (scrubMovedRef.current) {
                scrubMovedRef.current = false;
                return;
              }
              scrubAtClientX(e.currentTarget, e.clientX);
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              isScrubbingRef.current = true;
              scrubMovedRef.current = false;
              scrubStartXRef.current = e.clientX;
              if (typeof e.currentTarget.setPointerCapture === 'function') {
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch (err) {
                  console.warn('[board/chrome] ruler scrub pointer capture skipped', err);
                }
              }
              scrubAtClientX(e.currentTarget, e.clientX);
            }}
            onPointerMove={(e) => {
              if (!isScrubbingRef.current) return;
              if (Math.abs(e.clientX - scrubStartXRef.current) > 3) {
                scrubMovedRef.current = true;
              }
              scrubAtClientX(e.currentTarget, e.clientX);
            }}
            onPointerUp={(e) => {
              if (!isScrubbingRef.current) return;
              isScrubbingRef.current = false;
              if (
                typeof e.currentTarget.hasPointerCapture === 'function' &&
                e.currentTarget.hasPointerCapture(e.pointerId)
              ) {
                try {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                } catch (err) {
                  console.warn('[board/chrome] ruler scrub pointer release skipped', err);
                }
              }
            }}
            onPointerCancel={() => {
              isScrubbingRef.current = false;
              scrubMovedRef.current = false;
            }}
          >
            {beatSubTicks.map((pct, i) => (
              <span
                key={`bt-${i}`}
                className="c1-ruler-subtick"
                style={{ left: `${pct}%` }}
                aria-hidden="true"
              />
            ))}
            {loopGeom && (
              <div
                className={`c1-loop-brace ${loop ? 'is-active' : ''}`}
                style={{ left: `${loopGeom.leftPct}%`, width: `${loopGeom.widthPct}%` }}
              >
                <button
                  type="button"
                  className="c1-loop-handle is-start"
                  aria-label="Drag loop start"
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => handleLoopEdgeDown(e, 'start')}
                  onPointerMove={handleLoopEdgeMove}
                  onPointerUp={handleLoopEdgeUp}
                  onPointerCancel={handleLoopEdgeUp}
                />
                <button
                  type="button"
                  className="c1-loop-handle is-end"
                  aria-label="Drag loop end"
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => handleLoopEdgeDown(e, 'end')}
                  onPointerMove={handleLoopEdgeMove}
                  onPointerUp={handleLoopEdgeUp}
                  onPointerCancel={handleLoopEdgeUp}
                />
              </div>
            )}
            {visibleTicks.map((tick, idx) => {
              const pct = Math.max(0, Math.min(100, ((tick.timeSec - viewStart) / span) * 100));
              const isEnd = idx === visibleTicks.length - 1 && pct > 90;
              const barText = showTicksInRuler
                ? formatMusicalBarTick(tick.timeSec, bpm, timeSignature, tempoNodes)
                : tick.barLabel;
              return (
                <div
                  key={`${tick.bar}-${tick.timeSec.toFixed(2)}`}
                  className={`c1-ruler-tick ${isEnd ? 'is-end' : ''}`}
                  style={{ left: `${pct}%` }}
                >
                  {!isCompact && <span className="bar-n">{barText}</span>}
                  <span className="time-n">{tick.timeLabel}</span>
                </div>
              );
            })}
          </div>

          <div data-guide="board.section" className="c1-ruler-strip-sections" aria-label="Song sections and chords">
            {sectionPills.map((pill) => {
              const kind = classifySectionKind(pill.label);
              const isLooped = Boolean(
                loop &&
                  activeLoopRange &&
                  Math.abs(activeLoopRange.start - pill.startSec) < 0.8 &&
                  Math.abs(activeLoopRange.end - pill.endSec) < 0.8,
              );
              const isSelected = Boolean(
                selection &&
                  Math.abs(selection.start - pill.startSec) < 0.8 &&
                  Math.abs(selection.end - pill.endSec) < 0.8,
              );
              return (
                <Tooltip
                  key={pill.id}
                  title={`${pill.label}${pill.chordLabel ? ` · ${pill.chordLabel}` : ''}`}
                  description={`${formatTimecode(pill.startSec, false)}–${formatTimecode(pill.endSec, false)} · Click to select section · Double-click to loop & play`}
                >
                  <button
                    type="button"
                    className={`c1-sec-block is-${kind} ${isLooped ? 'is-looped' : ''} ${
                      isSelected ? 'is-selected' : ''
                    }`}
                    style={{ left: `${pill.x}px`, width: `${pill.width}px` }}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectPill(pill, false);
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      handleSelectPill(pill, true);
                    }}
                  >
                    <span className="sec-name">
                      {isLooped ? `↻ ${pill.displayLabel}` : pill.displayLabel}
                    </span>
                    {pill.chordLabel && <span className="sec-chord-chip">{pill.chordLabel}</span>}
                  </button>
                </Tooltip>
              );
            })}
          </div>

          <BoardPlayheadLine
            totalDuration={totalDuration}
            viewStart={viewStart}
            viewEnd={safeEnd}
            showCap
          />
        </div>
      </div>

      {/* Collapsible 22px Global Ruler Strip (0px collapsed) */}
      {activeGlobalLane && (
        <div
          className={`c1-ruler-wrap c1-desktop-only ${isSingleTrack ? 'is-single' : 'is-multi'}`}
          style={{ height: '22px', flex: '0 0 22px' }}
          aria-label={`Global ${activeGlobalLane} strip`}
        >
          <div
            className="c1-ruler-gutter"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '0 8px',
            }}
          >
            {activeGlobalLane === 'tempo' ? (
              <>
                <span className="c1-ruler-gutter-top">TEMPO · METER</span>
                <div className="c1-ruler-toggles">
                  <Tooltip title="Cycle Time Signature" description="Switch meter map (4/4, 3/4, 6/8, 5/4)">
                    <button
                      type="button"
                      className="c1-takes-toggle-pill active"
                      aria-label="Cycle time signature"
                      onClick={handleCycleMeter}
                    >
                      {timeSignature[0]}/{timeSignature[1]}
                    </button>
                  </Tooltip>
                  <Tooltip title="Detect Tempo & Beats" description="Analyze clip audio for BPM and beat grid">
                    <button
                      type="button"
                      className="c1-takes-toggle-pill"
                      disabled={analyzingKind !== null}
                      aria-label="Detect tempo and beats"
                      onClick={(e) => void handleAnalyzeLocalTempo(e)}
                    >
                      {analyzingKind === 'tempo' ? '…' : 'DETECT'}
                    </button>
                  </Tooltip>
                  <Tooltip title="Add Tempo Node" description="Insert tempo change at playhead">
                    <button
                      type="button"
                      className="c1-takes-toggle-pill"
                      aria-label="Add tempo node at playhead"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleAddTempoNodeAtSec(
                          dspHost.getPlayhead() || useDawStore.getState().playhead || 0,
                        );
                      }}
                    >
                      <Plus size={9} />
                      <span>NODE</span>
                    </button>
                  </Tooltip>
                </div>
              </>
            ) : activeGlobalLane === 'chords' ? (
              <>
                <span className="c1-ruler-gutter-top">CHORDS</span>
                <div className="c1-ruler-toggles">
                  <span className="c1-text-cyan">{songScore?.key || 'AUTO'}</span>
                  <Tooltip title="Detect Key & Chords" description="Analyze clip audio for musical key and chord sequence">
                    <button
                      type="button"
                      className="c1-takes-toggle-pill"
                      disabled={analyzingKind !== null}
                      aria-label="Detect key and chords"
                      onClick={(e) => void handleAnalyzeLocalChords(e)}
                    >
                      {analyzingKind === 'chords' ? '…' : 'DETECT'}
                    </button>
                  </Tooltip>
                </div>
              </>
            ) : (
              <>
                <span className="c1-ruler-gutter-top">MARKERS</span>
                <button
                  type="button"
                  className="c1-takes-toggle-pill"
                  aria-label="Add timeline marker"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleAddMarker();
                  }}
                >
                  <Plus size={9} />
                  <span>MARK</span>
                </button>
              </>
            )}
          </div>

          <div className="c1-ruler-strips">
            {activeGlobalLane === 'tempo' && (
              <div
                className="c1-ruler-strip-sections"
                style={{ height: '22px', flex: '0 0 22px' }}
                onClick={(e) => {
                  const sec = clientXToTime(e.clientX, true);
                  handleAddTempoNodeAtSec(sec);
                }}
              >
                {tempoNodes.map((node, idx) => {
                  const sec = beatToSeconds(node.beat, tempoNodes, bpm);
                  if (sec < viewStart - 0.05 || sec > safeEnd + 0.05) return null;
                  const leftPct = Math.max(0, Math.min(92, ((sec - viewStart) / span) * 100));
                  return (
                    <Tooltip
                      key={`tmp-${node.beat}-${idx}`}
                      title={`${Math.round(node.bpm)} BPM @ Beat ${node.beat + 1}`}
                      description="Click +4 BPM · Shift-click -4 BPM · Double-click to remove"
                    >
                      <button
                        type="button"
                        className="c1-sec-block is-chorus"
                        style={{ left: `${leftPct}%`, width: '68px' }}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleNudgeTempoNode(idx, e.shiftKey ? -4 : 4);
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          handleRemoveTempoNode(idx);
                        }}
                      >
                        <span className="sec-name">{Math.round(node.bpm)} BPM</span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            )}

            {activeGlobalLane === 'chords' && (
              <div
                className="c1-ruler-strip-sections"
                style={{ height: '22px', flex: '0 0 22px' }}
              >
                {chordPills.map((ch) => (
                  <button
                    key={ch.id}
                    type="button"
                    className="c1-sec-block is-default"
                    style={{ left: `${ch.leftPct}%`, width: `${ch.widthPct}%` }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelection({
                        start: Number(ch.startSec.toFixed(2)),
                        end: Number(ch.endSec.toFixed(2)),
                      });
                      dawEngine.seek(ch.startSec);
                      setPlayhead(ch.startSec, true);
                    }}
                  >
                    <span className="sec-name">{ch.chord}</span>
                  </button>
                ))}
              </div>
            )}

            {activeGlobalLane === 'markers' && (
              <div
                className="c1-ruler-strip-sections"
                style={{ height: '22px', flex: '0 0 22px' }}
                onDoubleClick={(e) => {
                  const sec = clientXToTime(e.clientX, false);
                  handleAddMarker(sec);
                }}
              >
                {allMarkers.map((mk) => {
                  const leftPct = Math.max(0, Math.min(92, ((mk.timeSec - viewStart) / span) * 100));
                  return (
                    <Tooltip
                      key={mk.id}
                      title={mk.label}
                      description={
                        mk.custom
                          ? 'Click to jump · Double-click to remove marker'
                          : 'Click to jump playhead to section marker'
                      }
                    >
                      <button
                        type="button"
                        className={`c1-sec-block ${mk.custom ? 'is-looped' : 'is-bridge'}`}
                        style={{ left: `${leftPct}%`, width: '72px' }}
                        onClick={(e) => {
                          e.stopPropagation();
                          dawEngine.seek(mk.timeSec);
                          setPlayhead(mk.timeSec, true);
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          if (mk.custom) {
                            removeMarker(mk.id);
                          }
                        }}
                      >
                        <span className="sec-name">{mk.label}</span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
};
