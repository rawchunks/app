import {
  composeWaveSculpts,
  getTrackOwnSculpt,
  type WaveSculptState,
} from '@/lib/audio/sculpt';
import { inferTrackRole } from '@/lib/daw/palette';
import {
  DEFAULT_WAVE_SCULPT,
  isIdentityWaveSculpt,
  type DAWTrack,
} from '@/lib/daw/types';
import type { AlignedLine, LyricsAlignment } from '@/lib/lyrics/api';
import { collapseWhitespace, isBracketOnlyLine } from '@/lib/lyrics/blocks';

export function findVocalTrack(tracks: readonly DAWTrack[]): DAWTrack | undefined {
  const vocalTracks = tracks.filter(
    (t) => t.clips.length > 0 && inferTrackRole(t.stemType || t.name, t.id) === 'vocals',
  );
  if (vocalTracks.length === 0) return undefined;
  return (
    vocalTracks.find((t) => (t.stemType || t.name || '').toLowerCase() !== 'backing_vocals') ??
    vocalTracks[0]
  );
}

export function resolveEffectiveLyricsSculpt(tracks: readonly DAWTrack[]): {
  sculpt: WaveSculptState;
  clipStart: number;
  clipDuration: number;
} {
  const masterTrack = tracks.find((t) => t.id === 'master');
  const vocalTrack = findVocalTrack(tracks);
  const primaryTrack = vocalTrack || masterTrack || tracks[0];
  const masterSculpt = getTrackOwnSculpt(masterTrack);
  const vocalSculpt = getTrackOwnSculpt(vocalTrack);
  let effectiveSculpt = composeWaveSculpts(masterSculpt, vocalSculpt);

  if (isIdentityWaveSculpt(effectiveSculpt)) {
    const anySculptedTrack = tracks.find((t) => {
      if (t.muted || t.mixer?.muted) return false;
      const own = getTrackOwnSculpt(t);
      return Boolean(own && !isIdentityWaveSculpt(own));
    });
    const fallbackOwn = getTrackOwnSculpt(anySculptedTrack);
    if (fallbackOwn) {
      effectiveSculpt = fallbackOwn;
    }
  }

  const clipStart = primaryTrack?.clips[0]?.startTime ?? masterTrack?.clips[0]?.startTime ?? 0;
  const clipDuration =
    masterTrack?.clips[0]?.duration ||
    primaryTrack?.clips[0]?.duration ||
    0;

  return {
    sculpt: effectiveSculpt || DEFAULT_WAVE_SCULPT,
    clipStart,
    clipDuration,
  };
}

export function interpolateTagTimestamps(lines: AlignedLine[]): void {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.isTag || line.start !== null) continue;

    let nextTimed: AlignedLine | undefined;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].isTag && lines[j].start !== null) {
        nextTimed = lines[j];
        break;
      }
    }

    let prevTimed: AlignedLine | undefined;
    for (let j = i - 1; j >= 0; j--) {
      if (!lines[j].isTag && lines[j].end !== null) {
        prevTimed = lines[j];
        break;
      }
    }

    if (nextTimed && nextTimed.start !== null) {
      const prevEnd = prevTimed?.end ?? 0;
      const tagStart = Math.max(prevEnd, Math.max(0, nextTimed.start - 0.25));
      line.start = Number(tagStart.toFixed(3));
      line.end = Number(nextTimed.start.toFixed(3));
    } else if (prevTimed && prevTimed.end !== null) {
      line.start = prevTimed.end;
      line.end = prevTimed.end;
    }
  }
}

export function normalizeAlignmentLines(alignment: LyricsAlignment): LyricsAlignment {
  const normalizedLines: AlignedLine[] = [];

  for (const line of alignment.lines) {
    const isTag = Boolean(line.isTag || isBracketOnlyLine(line.text));
    if (isTag || !line.words || line.words.length === 0) {
      normalizedLines.push({
        ...line,
        isTag,
        index: normalizedLines.length,
      });
      continue;
    }

    const words = line.words;
    normalizedLines.push({
      index: normalizedLines.length,
      text: line.text,
      isTag: false,
      start: words[0]?.start ?? line.start,
      end: words[words.length - 1]?.end ?? line.end,
      words,
    });
  }

  interpolateTagTimestamps(normalizedLines);

  return {
    ...alignment,
    lines: normalizedLines,
    words: normalizedLines.flatMap((l) => l.words),
  };
}

export function isLyricsAlignmentDirty(
  lyrics: string,
  lyricsAlignment: LyricsAlignment | null,
): boolean {
  if (!lyricsAlignment?.lines || lyricsAlignment.lines.length === 0) return false;
  const alignedText = collapseWhitespace(
    lyricsAlignment.lines
      .filter((l) => !l.isTag && !isBracketOnlyLine(l.text))
      .map((l) => l.text.trim())
      .filter(Boolean)
      .join(' '),
  );
  const currentNonTagText = collapseWhitespace(
    lyrics
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => Boolean(l) && !isBracketOnlyLine(l))
      .join(' '),
  );
  return currentNonTagText !== alignedText;
}

export function buildDisplayAlignment(
  lyrics: string,
  lyricsAlignment: LyricsAlignment | null,
): LyricsAlignment | null {
  const baseNorm =
    lyricsAlignment && Array.isArray(lyricsAlignment.lines) && lyricsAlignment.lines.length > 0
      ? normalizeAlignmentLines(lyricsAlignment)
      : null;

  if (!baseNorm || !baseNorm.lines.some((l) => typeof l.start === 'number')) {
    return null;
  }

  const rawLines = lyrics
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (rawLines.length === 0) {
    return baseNorm;
  }

  const dirty = isLyricsAlignmentDirty(lyrics, baseNorm);
  if (!dirty) {
    const hasCustomTags = rawLines.some((l) => isBracketOnlyLine(l));
    const baseHasTags = baseNorm.lines.some((l) => l.isTag);
    if (!hasCustomTags || baseHasTags) {
      return baseNorm;
    }
  }

  const baseSungLines = baseNorm.lines.filter((l) => !l.isTag);
  const totalRawSung = Math.max(1, rawLines.filter((l) => !isBracketOnlyLine(l)).length);
  let sungCounter = 0;

  const mergedLines: AlignedLine[] = rawLines.map((lineText, idx) => {
    if (isBracketOnlyLine(lineText)) {
      return {
        index: idx,
        text: lineText,
        isTag: true,
        start: null,
        end: null,
        words: [],
      };
    }
    const exactMatch = baseSungLines.find(
      (b) => b.text.trim().toLowerCase() === lineText.toLowerCase(),
    );
    const proportionalMatch =
      baseSungLines.length > 0
        ? baseSungLines[
            Math.min(
              baseSungLines.length - 1,
              Math.floor((sungCounter / totalRawSung) * baseSungLines.length),
            )
          ]
        : null;
    sungCounter++;
    const matched = exactMatch ?? proportionalMatch;
    return {
      index: idx,
      text: lineText,
      isTag: false,
      start: matched?.start ?? null,
      end: matched?.end ?? null,
      words: exactMatch ? exactMatch.words : [],
    };
  });

  interpolateTagTimestamps(mergedLines);

  return {
    source: baseNorm.source ?? 'scribe',
    updatedAt: baseNorm.updatedAt ?? new Date().toISOString(),
    lines: mergedLines,
    words: mergedLines.flatMap((l) => l.words),
  };
}

export function computeTagRanges(
  lines: readonly AlignedLine[],
): Map<number, { start: number; end: number }> {
  const ranges = new Map<number, { start: number; end: number }>();
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]?.isTag) continue;
    let firstStart: number | null = null;
    let lastEnd: number | null = null;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (next.isTag) break;
      if (typeof next.start === 'number' && firstStart === null) firstStart = next.start;
      if (typeof next.end === 'number') lastEnd = next.end;
      else if (typeof next.start === 'number') lastEnd = next.start;
    }
    if (firstStart !== null && lastEnd !== null && lastEnd >= firstStart) {
      ranges.set(i, { start: firstStart, end: lastEnd });
    }
  }
  return ranges;
}
