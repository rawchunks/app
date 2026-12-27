import { memo, useId, useMemo } from 'react';
import type { DAWTrack } from '../../lib/daw/types';
import { sequence } from '../../lib/daw/notes';
import { useDawStore } from '../../lib/daw/store';

export interface Props {
  track: DAWTrack;
  bpm: number;
  duration: number;
  color: string;
  viewStart?: number;
  viewEnd?: number;
}

export const Notes = memo(function Notes({
  track,
  bpm,
  duration,
  color,
  viewStart,
  viewEnd,
}: Props) {
  const id = useId();
  const timeSignature = useDawStore((s) => s.timeSignature);
  const pattern = useMemo(
    () => sequence(track, bpm, { timeSignature }),
    [
      track.type,
      track.instrumentKind,
      track.pianoRollNotes,
      track.midiNotes,
      track.sequencerVoices,
      track.drumPattern,
      track.strudelCode,
      track.patternCode,
      track.clips,
      bpm,
      timeSignature,
    ],
  );
  const safeDuration = Math.max(0.01, duration);
  const safeStart = Math.max(0, Math.min(safeDuration, viewStart ?? 0));
  const safeEnd =
    viewEnd !== undefined && viewEnd > safeStart
      ? Math.min(safeDuration, viewEnd)
      : safeDuration;
  const viewSpan = Math.max(0.01, safeEnd - safeStart);

  return (
    <svg
      className="board-notes"
      role="img"
      aria-label={`${track.name} notes`}
      viewBox={`${safeStart} 0 ${viewSpan} ${pattern.rows}`}
      preserveAspectRatio="none"
    >
      <defs>
        <pattern id={id} patternUnits="userSpaceOnUse" width={pattern.duration} height={pattern.rows}>
          {pattern.notes.flatMap((note) => {
            const overflow = note.start + note.duration > pattern.duration;
            return [0, ...(overflow ? [-pattern.duration] : [])].map((offset) => (
              <rect
                key={`${note.id}-${offset}`}
                x={note.start + offset}
                y={note.row + 0.15}
                width={Math.max(0.02, note.duration * 0.92)}
                height={0.7}
                fill={color}
                fillOpacity={note.muted ? 0.15 : 0.35 + note.velocity * 0.65}
              >
                <title>{note.label}</title>
              </rect>
            ));
          })}
        </pattern>
      </defs>
      <rect x={safeStart} width={viewSpan} height={pattern.rows} fill={`url(#${id})`} />
    </svg>
  );
}, (prev, next) =>
  prev.track.type === next.track.type &&
  prev.track.instrumentKind === next.track.instrumentKind &&
  prev.track.name === next.track.name &&
  prev.track.pianoRollNotes === next.track.pianoRollNotes &&
  prev.track.midiNotes === next.track.midiNotes &&
  prev.track.sequencerVoices === next.track.sequencerVoices &&
  prev.track.drumPattern === next.track.drumPattern &&
  prev.track.strudelCode === next.track.strudelCode &&
  prev.track.patternCode === next.track.patternCode &&
  prev.track.clips === next.track.clips &&
  prev.bpm === next.bpm &&
  prev.duration === next.duration &&
  prev.color === next.color &&
  prev.viewStart === next.viewStart &&
  prev.viewEnd === next.viewEnd,
);
