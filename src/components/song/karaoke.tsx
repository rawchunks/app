import React from 'react';
import { Loader2 } from 'lucide-react';
import type { AlignedLine, AlignedWord, PublicLyrics } from '@/lib/lyrics/api';
import { wordPhase } from '@/lib/lyrics/sync';

export function buildCleanLyricLines(lyricsData: PublicLyrics | null): AlignedLine[] {
  const raw = lyricsData?.alignment?.lines;
  if (!raw || raw.length === 0) return [];
  const result: AlignedLine[] = [];
  for (const line of raw) {
    if (!line || line.isTag) continue;
    const words: AlignedWord[] = (line.words || []).filter(
      (w) => w && typeof w.text === 'string' && w.text.trim(),
    );
    const text =
      words.length > 0 ? words.map((w) => w.text.trim()).join(' ') : (line.text || '').trim();
    if (!text) continue;
    result.push({
      index: result.length,
      text,
      isTag: false,
      start: words.length > 0 ? words[0].start : line.start,
      end: words.length > 0 ? words[words.length - 1].end : line.end,
      words,
    });
  }
  return result;
}

export interface KaraokeLineProps {
  line: AlignedLine;
  role: 'past' | 'active' | 'upcoming';
  activeLineIndex: number;
  currentSec: number;
  isPlaying: boolean;
  onJump: (sec: number) => void;
}

export const KaraokeLine: React.FC<KaraokeLineProps> = ({
  line,
  role,
  activeLineIndex,
  currentSec,
  isPlaying,
  onJump,
}) => {
  const seekSec = line.start ?? 0;
  const dist = Math.abs(line.index - Math.max(0, activeLineIndex));

  return (
    <div
      className={`song-karaoke-line is-${role}`}
      data-dist={dist}
      role="button"
      tabIndex={0}
      onClick={() => onJump(seekSec)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onJump(seekSec);
        }
      }}
    >
      {line.words.length > 0 ? (
        line.words.map((w, wi) => {
          const phase =
            role === 'active' && isPlaying
              ? wordPhase(w, currentSec, { leadIn: 0.05, tailOut: 0.14 })
              : 'upcoming';
          const isActiveWord = phase === 'active';
          const isSungWord = phase === 'past';
          return (
            <span
              key={wi}
              className={`song-karaoke-word ${isActiveWord ? 'is-word-active' : isSungWord ? 'is-word-sung' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                onJump(w.start);
              }}
            >
              {w.text}
              {wi < line.words.length - 1 ? ' ' : ''}
            </span>
          );
        })
      ) : (
        <span>{line.text}</span>
      )}
    </div>
  );
};

export interface KaraokeStageProps {
  lines: readonly AlignedLine[];
  activeLineIndex: number;
  currentSec: number;
  isPlaying: boolean;
  isTranscribing: boolean;
  windowSize?: 3 | 5;
  inline?: boolean;
  onJump: (sec: number) => void;
}

export const KaraokeStage: React.FC<KaraokeStageProps> = ({
  lines,
  activeLineIndex,
  currentSec,
  isPlaying,
  isTranscribing,
  windowSize = 5,
  inline = false,
  onJump,
}) => {
  const hasLyrics = lines.length > 0;
  const centerIdx = Math.max(0, activeLineIndex);
  const radius = windowSize === 3 ? 1 : 2;
  const sliceStart = Math.max(
    0,
    Math.min(centerIdx - radius, Math.max(0, lines.length - windowSize)),
  );
  const visibleLines = lines.slice(sliceStart, sliceStart + windowSize);

  if (inline) {
    if (hasLyrics) {
      return (
        <div className="song-mobile-inline-lyrics" aria-label="Synced lyrics" aria-live="polite">
          {visibleLines.map((line) => {
            const role =
              line.index < activeLineIndex
                ? 'past'
                : line.index === activeLineIndex
                  ? 'active'
                  : 'upcoming';
            return (
              <KaraokeLine
                key={`${line.index}-${line.start ?? 'x'}`}
                line={line}
                role={role}
                activeLineIndex={activeLineIndex}
                currentSec={currentSec}
                isPlaying={isPlaying}
                onJump={onJump}
              />
            );
          })}
        </div>
      );
    }
    return (
      <div className="song-lyrics-syncing-pill" aria-live="polite">
        <Loader2 size={13} className="song-spin" />
        <span>SYNCING LYRICS…</span>
      </div>
    );
  }

  if (hasLyrics) {
    return (
      <div className="song-lyrics-stage" aria-label="Synced lyrics" aria-live="polite">
        <div className="song-lyrics-window">
          {visibleLines.map((line) => {
            const role =
              line.index < activeLineIndex
                ? 'past'
                : line.index === activeLineIndex
                  ? 'active'
                  : 'upcoming';
            return (
              <KaraokeLine
                key={`${line.index}-${line.start ?? 'x'}`}
                line={line}
                role={role}
                activeLineIndex={activeLineIndex}
                currentSec={currentSec}
                isPlaying={isPlaying}
                onJump={onJump}
              />
            );
          })}
        </div>
      </div>
    );
  }

  if (isTranscribing) {
    return (
      <div className="song-lyrics-stage is-syncing" aria-live="polite">
        <div className="song-lyrics-syncing-pill">
          <Loader2 size={13} className="song-spin" />
          <span>SYNCING LYRICS…</span>
        </div>
      </div>
    );
  }

  return (
    <div className="song-companion-empty">
      <span>Instrumental track</span>
    </div>
  );
};

export interface CinemaCaptionsProps {
  lines: readonly AlignedLine[];
  activeLineIndex: number;
  currentSec: number;
  isPlaying: boolean;
  onJump: (sec: number) => void;
}

export const CinemaCaptions: React.FC<CinemaCaptionsProps> = ({
  lines,
  activeLineIndex,
  currentSec,
  isPlaying,
  onJump,
}) => {
  const start = Math.max(0, activeLineIndex);
  const captionLines = lines.slice(start, Math.min(lines.length, start + 2));
  if (captionLines.length === 0) return null;

  return (
    <div
      className="song-cinema-subtitles"
      aria-live="polite"
      onClick={(e) => e.stopPropagation()}
    >
      {captionLines.map((line) => {
        const role = line.index === activeLineIndex ? 'active' : 'upcoming';
        return (
          <KaraokeLine
            key={`${line.index}-${line.start ?? 'x'}`}
            line={line}
            role={role}
            activeLineIndex={activeLineIndex}
            currentSec={currentSec}
            isPlaying={isPlaying}
            onJump={onJump}
          />
        );
      })}
    </div>
  );
};
