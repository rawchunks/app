import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Play, Square } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { secondsPerBar } from '@/lib/daw/snap';
import type { ScoreSection } from '@/lib/daw/types';
import { Tooltip } from '@/components/ui/tooltip';

export interface ClipLauncherProps {
  quantBars?: number;
  onCycleQuant?: () => void;
}

function formatClock(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function sectionTone(label: string): string {
  const lower = label.toLowerCase();
  if (lower.includes('chorus') || lower.includes('hook') || lower.includes('drop')) return 'var(--accent)';
  if (lower.includes('bridge') || lower.includes('outro') || lower.includes('solo')) return 'var(--violet)';
  if (lower.includes('pre')) return 'var(--amber)';
  return 'var(--primary)';
}

export const ClipLauncher: React.FC<ClipLauncherProps> = ({ quantBars = 1, onCycleQuant }) => {
  const songScore = useDawStore((s) => s.songScore);
  const duration = useDawStore((s) => s.duration);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const tracks = useDawStore((s) => s.tracks);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const setSelection = useDawStore((s) => s.setSelection);
  const setLoop = useDawStore((s) => s.setLoop);
  const setLoopRange = useDawStore((s) => s.setLoopRange);

  const [activeClipId, setActiveClipId] = useState<string | null>(null);
  const [queuedClipId, setQueuedClipId] = useState<string | null>(null);
  const [page, setPage] = useState<number>(0);
  const quantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const launchSeqRef = useRef<number>(0);

  const cancelQueuedLaunch = useCallback(() => {
    launchSeqRef.current += 1;
    if (quantTimerRef.current) {
      clearTimeout(quantTimerRef.current);
      quantTimerRef.current = null;
    }
    setQueuedClipId(null);
  }, []);

  useEffect(() => () => cancelQueuedLaunch(), [cancelQueuedLaunch]);

  // Cancel any pending quantized trigger whenever transport stops externally or tempo/sections change
  useEffect(() => {
    if (!isPlaying) {
      cancelQueuedLaunch();
      setActiveClipId(null);
    }
  }, [isPlaying, cancelQueuedLaunch]);

  useEffect(() => {
    cancelQueuedLaunch();
  }, [bpm, timeSignature, quantBars, cancelQueuedLaunch]);

  const secPerBar = secondsPerBar(bpm, timeSignature);
  const totalDur = Math.max(1, duration || songScore?.durationSec || 180);

  const sections = useMemo<ScoreSection[]>(() => {
    if (songScore?.sections && songScore.sections.length > 0) {
      return songScore.sections;
    }
    if (sectionEdits.length > 0) {
      return sectionEdits.map((edit, idx) => ({
        id: edit.id,
        label: `Region ${idx + 1}`,
        startSec: Number(edit.region.start.toFixed(2)),
        endSec: Number(edit.region.end.toFixed(2)),
      }));
    }
    return [];
  }, [songScore?.sections, sectionEdits]);

  const masterPeaks = useMemo(() => {
    const mst = tracks.find((t) => t.id === 'master');
    return mst?.clips[0]?.peaks ?? [];
  }, [tracks]);

  // Sync highlighted section clip with live playhead without high-frequency re-renders
  useEffect(() => {
    let lastId: string | null = null;
    return dspHost.subscribeTime((sec) => {
      if (!dspHost.isPlaying()) return;
      const match = sections.find((s) => sec >= s.startSec && sec < s.endSec)?.id ?? null;
      if (match !== lastId) {
        lastId = match;
        setActiveClipId(match);
      }
    });
  }, [sections]);

  const perPage = 6;
  const pageCount = Math.max(1, Math.ceil(sections.length / perPage));
  const safePage = Math.max(0, Math.min(page, pageCount - 1));
  const visibleSections = sections.slice(safePage * perPage, (safePage + 1) * perPage);

  const executeLaunch = useCallback(
    (sec: ScoreSection) => {
      if (quantTimerRef.current) {
        clearTimeout(quantTimerRef.current);
        quantTimerRef.current = null;
      }
      setQueuedClipId(null);
      setActiveClipId(sec.id);
      setSelection({ start: sec.startSec, end: sec.endSec });
      setLoop(true);
      setLoopRange(sec.startSec, sec.endSec);
      dawEngine.setLoop(true, sec.startSec, sec.endSec);
      dawEngine.seek(sec.startSec);
      if (!dspHost.isPlaying()) {
        void dawEngine.startTransport();
      }
    },
    [setSelection, setLoop, setLoopRange],
  );

  const launchSection = useCallback(
    (sec: ScoreSection) => {
      const wasQueued = queuedClipId === sec.id;
      cancelQueuedLaunch();
      const seq = launchSeqRef.current;

      if (!wasQueued && quantBars > 0 && dspHost.isPlaying()) {
        const gridSec = Math.max(0.25, secPerBar * quantBars);
        const nowSec = Math.max(0, dawEngine.getCurrentTime());
        const remSec = gridSec - (nowSec % gridSec);
        if (remSec > 0.04 && remSec < gridSec) {
          setQueuedClipId(sec.id);
          quantTimerRef.current = setTimeout(() => {
            quantTimerRef.current = null;
            if (launchSeqRef.current !== seq || !dspHost.isPlaying()) return;
            executeLaunch(sec);
          }, Math.round(remSec * 1000));
          return;
        }
      }
      executeLaunch(sec);
    },
    [queuedClipId, cancelQueuedLaunch, quantBars, secPerBar, executeLaunch],
  );

  const handleStopAll = useCallback(() => {
    cancelQueuedLaunch();
    dawEngine.stopTransport();
    setLoop(false);
    setActiveClipId(null);
  }, [cancelQueuedLaunch, setLoop]);

  const handleSceneLaunch = () => {
    const target = sections.find((s) => s.id === activeClipId) ?? visibleSections[0];
    if (target) launchSection(target);
  };

  return (
    <div className="wb-clips-panel">
      <div className="wb-micro-title">
        <span className="is-green">▦ SECTION CLIPS ({sections.length})</span>
        <div className="wb-pill-strip">
          {onCycleQuant && (
            <Tooltip
              title="Clip Launch Quantization"
              description="Cycle launch snap grid (Free, 1 bar, 2 bars, 4 bars)"
            >
              <button type="button" className="wb-btn-xs" onClick={onCycleQuant}>
                QUANT {quantBars === 0 ? 'FREE' : `${quantBars} BAR`}
              </button>
            </Tooltip>
          )}
          <Tooltip title="Launch Active Scene" description="Play and loop the highlighted song section">
            <button
              type="button"
              className="wb-btn-xs is-green"
              disabled={sections.length === 0}
              onClick={handleSceneLaunch}
            >
              <Play size={10} /> SCENE
            </button>
          </Tooltip>
          <Tooltip title="Stop All Clips" description="Stop transport playback and clear section loop">
            <button type="button" className="wb-btn-xs is-danger" onClick={handleStopAll}>
              <Square size={10} /> STOP ALL
            </button>
          </Tooltip>
          {pageCount > 1 && (
            <div className="wb-pager-inline">
              <Tooltip title="Previous Sections">
                <button
                  type="button"
                  className="wb-btn-xs"
                  disabled={safePage <= 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  aria-label="Previous sections"
                >
                  <ChevronLeft size={9} />
                </button>
              </Tooltip>
              <span className="wb-pager-txt">{safePage + 1}/{pageCount}</span>
              <Tooltip title="Next Sections">
                <button
                  type="button"
                  className="wb-btn-xs"
                  disabled={safePage >= pageCount - 1}
                  onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                  aria-label="Next sections"
                >
                  <ChevronRight size={9} />
                </button>
              </Tooltip>
            </div>
          )}
        </div>
      </div>

      <div className="wb-clips-grid">
        {visibleSections.length === 0 ? (
          <div className="wb-mst-meta">
            No analyzed sections yet — select a timeline region or run structure analysis to launch section loops.
          </div>
        ) : (
          visibleSections.map((sec) => {
          const bars = Math.max(1, Math.round((sec.endSec - sec.startSec) / Math.max(0.5, secPerBar)));
          const color = sec.color || sectionTone(sec.label);
          const isActive = activeClipId === sec.id && isPlaying;
          const isQueued = queuedClipId === sec.id;
          const chords = (songScore?.chords ?? [])
            .filter((c) => c.startSec < sec.endSec && c.endSec > sec.startSec)
            .map((c) => c.chord)
            .filter((v, i, arr) => arr.indexOf(v) === i)
            .slice(0, 3);

          // Sample 18 real waveform bars for this section slice
          const barCount = 18;
          const startIdx = Math.floor((sec.startSec / totalDur) * masterPeaks.length);
          const endIdx = Math.max(startIdx + 1, Math.floor((sec.endSec / totalDur) * masterPeaks.length));
          const miniBars = Array.from({ length: barCount }, (_, i) => {
            if (masterPeaks.length > 0) {
              const pIdx = Math.min(
                masterPeaks.length - 1,
                startIdx + Math.floor((i / barCount) * Math.max(1, endIdx - startIdx)),
              );
              return Math.max(0.16, Math.min(1, masterPeaks[pIdx] ?? 0.35));
            }
            return 0.14;
          });

          return (
            <Tooltip
              key={sec.id}
              title={`Loop ${sec.label}`}
              description={`${formatClock(sec.startSec)}–${formatClock(sec.endSec)} (${bars} bars) · Click to launch & loop`}
            >
              <button
                type="button"
                className={`wb-clip-card ${isActive ? 'is-playing' : ''} ${isQueued ? 'is-queued' : ''}`}
                style={{ '--clip-color': color } as React.CSSProperties}
                onClick={() => launchSection(sec)}
              >
                <div className="wb-clip-head">
                  <span className="wb-clip-name">
                    <Play size={10} /> {sec.label}
                  </span>
                  <span className="wb-clip-bars">{isQueued ? 'NEXT' : `${bars}B`}</span>
                </div>

                <svg className="wb-clip-wave" viewBox="0 0 100 22" preserveAspectRatio="none" aria-hidden="true">
                  {miniBars.map((amp, i) => {
                    const h = amp * 18;
                    return (
                      <rect
                        key={i}
                        x={1 + i * 5.5}
                        y={11 - h / 2}
                        width={3.6}
                        height={h}
                        rx={1}
                        fill={color}
                        opacity={isActive ? 0.95 : 0.6}
                      />
                    );
                  })}
                </svg>

                <div className="wb-clip-foot">
                  <span className="wb-clip-time">
                    {formatClock(sec.startSec)}–{formatClock(sec.endSec)}
                  </span>
                  {chords.length > 0 && <span className="wb-clip-chords">{chords.join(' · ')}</span>}
                </div>
              </button>
            </Tooltip>
          );
        }))}
      </div>
    </div>
  );
};
