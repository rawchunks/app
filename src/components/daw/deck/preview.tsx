import React, { useEffect, useMemo, useState } from 'react';
import {
  extractPeaksFromUrl,
  magnitudes as peaksToMagnitudes,
  readPeaks,
} from '@/lib/audio/peaks';
import type { Task } from '@/lib/schema';

const SAMPLE_COUNT = 24;

function readCachedMagnitudes(url?: string): number[] {
  const cached = url ? readPeaks(url, SAMPLE_COUNT) : null;
  return cached ? peaksToMagnitudes(cached) : [];
}

export interface PreviewProps {
  task: Task;
  audioUrl?: string;
  peaks?: number[];
  selectionRatio: { start: number; end: number } | null;
  intensity: number;
}

/**
 * Live graphical micro-preview for the AI Deck.
 * Renders real waveform peaks from the active track/master clip alongside target region geometry.
 */
export const DeckMicroPreview: React.FC<PreviewProps> = ({
  task,
  audioUrl,
  peaks: customPeaks,
  selectionRatio,
  intensity,
}) => {
  const [loadedPeaks, setLoadedPeaks] = useState<number[]>(() =>
    customPeaks && customPeaks.length > 0 ? customPeaks : readCachedMagnitudes(audioUrl),
  );

  useEffect(() => {
    if (customPeaks && customPeaks.length > 0) {
      setLoadedPeaks((prev) => (prev === customPeaks ? prev : customPeaks));
      return;
    }

    const syncPeaks = readCachedMagnitudes(audioUrl);
    setLoadedPeaks((prev) =>
      prev === syncPeaks || (prev.length === 0 && syncPeaks.length === 0) ? prev : syncPeaks,
    );
    if (syncPeaks.length > 0 || !audioUrl) {
      return;
    }

    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const load = () => {
      extractPeaksFromUrl(audioUrl, SAMPLE_COUNT, 'normal')
        .then((next) => {
          if (active && next.length > 0) {
            setLoadedPeaks(next);
          }
        })
        .catch((err) => {
          if (!active) return;
          if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') {
            retryTimer = setTimeout(load, 80);
          }
        });
    };

    load();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [customPeaks, audioUrl]);

  const bars = useMemo(() => {
    const source = customPeaks && customPeaks.length > 0 ? customPeaks : loadedPeaks;
    if (source.length === 0) return [];
    const out: number[] = [];
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      const start = Math.floor((i * source.length) / SAMPLE_COUNT);
      const end = Math.max(start + 1, Math.floor(((i + 1) * source.length) / SAMPLE_COUNT));
      let peak = 0;
      for (let j = start; j < end && j < source.length; j++) {
        const value = Math.abs(source[j] || 0);
        if (value > peak) peak = value;
      }
      out.push(Math.max(0.08, Math.min(1, peak)));
    }
    return out;
  }, [customPeaks, loadedPeaks]);

  const selStart = selectionRatio ? selectionRatio.start : task === 'extend' ? 0.72 : 0.2;
  const selEnd = selectionRatio ? selectionRatio.end : task === 'extend' ? 1.0 : 0.8;
  const zoneColor = task === 'extend' ? 'var(--primary)' : 'var(--accent)';

  return (
    <svg
      className="deck-live-micro-svg"
      viewBox="0 0 96 24"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <rect
        x={selStart * 96}
        y={1}
        width={Math.max(8, (selEnd - selStart) * 96)}
        height={22}
        rx={2}
        fill={zoneColor}
        fillOpacity={0.18}
        stroke={zoneColor}
        strokeOpacity={0.75}
        strokeWidth="1"
      />

      {bars.length > 0 ? (
        bars.map((amp, idx) => {
          const ratio = idx / SAMPLE_COUNT;
          const inZone = ratio >= selStart && ratio <= selEnd;
          const h = Math.max(3, amp * 18);
          const y = 12 - h / 2;
          return (
            <rect
              key={idx}
              x={idx * 4 + 1}
              y={y}
              width={2.4}
              height={h}
              rx={1}
              fill={inZone ? zoneColor : 'var(--text)'}
              fillOpacity={inZone ? 1 : 0.32}
            />
          );
        })
      ) : (
        <line
          x1="2"
          y1="12"
          x2="94"
          y2="12"
          stroke="var(--text)"
          strokeOpacity="0.24"
          strokeWidth="1"
          strokeDasharray="2 2"
        />
      )}

      <path
        d={`M 2 ${20 - intensity * 12} Q 48 ${4 + (1 - intensity) * 12} 94 ${18 - intensity * 10}`}
        fill="none"
        stroke="var(--primary)"
        strokeWidth="1.4"
        strokeDasharray={task === 'extract' ? '2 2' : undefined}
        opacity="0.9"
      />
    </svg>
  );
};

export interface GraphicProps {
  actionId: string;
  isActive: boolean;
}

/**
 * Per-tile mini graphical glyph for each AI operation.
 */
export const OperationMiniGraphic: React.FC<GraphicProps> = ({ actionId, isActive }) => {
  const stroke = isActive ? 'var(--primary)' : 'var(--accent)';
  const strokeOpacity = isActive ? 1 : 0.75;

  if (actionId === 'edit') {
    return (
      <svg className="deck-op-mini-svg" viewBox="0 0 36 12" aria-hidden="true">
        <line x1="1" y1="6" x2="10" y2="6" stroke="var(--text)" strokeOpacity="0.3" strokeWidth="1.5" />
        <rect
          x="10"
          y="1"
          width="16"
          height="10"
          rx="1.5"
          fill="var(--accent)"
          fillOpacity="0.18"
          stroke={stroke}
          strokeOpacity={strokeOpacity}
          strokeWidth="1"
        />
        <path
          d="M 12 8 L 15 3 L 18 9 L 21 4 L 24 7"
          fill="none"
          stroke={stroke}
          strokeOpacity={strokeOpacity}
          strokeWidth="1.3"
        />
        <line x1="26" y1="6" x2="35" y2="6" stroke="var(--text)" strokeOpacity="0.3" strokeWidth="1.5" />
      </svg>
    );
  }

  if (actionId === 'lego') {
    return (
      <svg className="deck-op-mini-svg" viewBox="0 0 36 12" aria-hidden="true">
        <line
          x1="2"
          y1="9"
          x2="34"
          y2="9"
          stroke="var(--text)"
          strokeOpacity="0.32"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <line
          x1="6"
          y1="4"
          x2="30"
          y2="4"
          stroke={stroke}
          strokeOpacity={strokeOpacity}
          strokeWidth="2.2"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (actionId === 'extend') {
    return (
      <svg className="deck-op-mini-svg" viewBox="0 0 36 12" aria-hidden="true">
        <rect x="2" y="3" width="18" height="6" rx="1" fill="var(--text)" fillOpacity="0.28" />
        <rect
          x="21"
          y="2"
          width="13"
          height="8"
          rx="1"
          fill="var(--primary)"
          fillOpacity="0.22"
          stroke={stroke}
          strokeOpacity={strokeOpacity}
          strokeWidth="1.2"
          strokeDasharray="2 1"
        />
      </svg>
    );
  }

  if (actionId === 'complete') {
    return (
      <svg className="deck-op-mini-svg" viewBox="0 0 36 12" aria-hidden="true">
        <line x1="3" y1="3" x2="33" y2="3" stroke={stroke} strokeOpacity={strokeOpacity} strokeWidth="1.6" />
        <line x1="3" y1="6" x2="29" y2="6" stroke="var(--accent)" strokeOpacity="0.75" strokeWidth="1.6" />
        <line x1="3" y1="9" x2="35" y2="9" stroke="var(--stem-master)" strokeOpacity="0.85" strokeWidth="1.6" />
      </svg>
    );
  }

  if (actionId === 'remix') {
    return (
      <svg className="deck-op-mini-svg" viewBox="0 0 36 12" aria-hidden="true">
        <path
          d="M 2 9 Q 10 2 18 6 T 34 3"
          fill="none"
          stroke="var(--text)"
          strokeOpacity="0.35"
          strokeWidth="1.4"
        />
        <path
          d="M 2 4 Q 12 10 20 5 T 34 8"
          fill="none"
          stroke={stroke}
          strokeOpacity={strokeOpacity}
          strokeWidth="1.5"
        />
      </svg>
    );
  }

  return (
    <svg className="deck-op-mini-svg" viewBox="0 0 36 12" aria-hidden="true">
      <path
        d="M 2 6 L 14 6 L 24 2 L 34 2"
        fill="none"
        stroke={stroke}
        strokeOpacity={strokeOpacity}
        strokeWidth="1.5"
      />
      <path
        d="M 14 6 L 24 10 L 34 10"
        fill="none"
        stroke="var(--text)"
        strokeOpacity="0.4"
        strokeWidth="1.4"
      />
    </svg>
  );
};
