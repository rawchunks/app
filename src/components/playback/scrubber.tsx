import React, { useEffect, useRef, useState } from 'react';
import { useScrub } from '@/hooks/use-scrub';
import { mmss } from '@/lib/format';
import { store, type State } from '@/lib/store';

export const Scrubber: React.FC = () => {
  const progressRef = useRef<HTMLDivElement>(null);
  const [ariaState, setAriaState] = useState(() => {
    const s = store.getState();
    return {
      now: Math.round(s.playhead),
      max: Math.max(0, Math.round(s.duration)),
      isPreview: s.isPreview,
    };
  });

  useEffect(() => {
    const sync = (s: State) => {
      const ratio = s.duration > 0 ? Math.max(0, Math.min(1, s.playhead / s.duration)) : 0;
      if (progressRef.current) {
        progressRef.current.style.setProperty('--scrubber-scale', String(ratio));
      }
      const nextNow = Math.round(s.playhead);
      const nextMax = Math.max(0, Math.round(s.duration));
      const nextPreview = s.isPreview;
      setAriaState((prev) =>
        prev.now === nextNow && prev.max === nextMax && prev.isPreview === nextPreview
          ? prev
          : { now: nextNow, max: nextMax, isPreview: nextPreview },
      );
    };
    sync(store.getState());
    return store.subscribe(sync);
  }, []);

  const scrub = useScrub<HTMLDivElement>({
    duration: ariaState.max,
    currentTime: ariaState.now,
    onSeek: (sec) => store.setPlayhead(sec),
    step: 5,
    coarseStep: 15,
    disabled: ariaState.max <= 0,
  });

  return (
    <div
      ref={scrub.ref}
      className="player-scrubber"
      {...scrub.ariaProps}
      tabIndex={0}
      aria-label="Seek track position"
      aria-valuetext={`${mmss(ariaState.now)} of ${ariaState.max > 0 ? mmss(ariaState.max) : '--:--'}`}
      {...scrub.handlers}
    >
      <div className="player-scrubber-track">
        <div
          ref={progressRef}
          className={`player-scrubber-progress ${ariaState.isPreview ? 'is-preview' : ''}`.trim()}
        />
        <div className="player-scrubber-selection" style={{ display: 'none' }} />
      </div>
    </div>
  );
};

export const TimeReadout: React.FC = () => {
  const [times, setTimes] = useState(() => {
    const s = store.getState();
    return {
      playheadSec: Math.floor(s.playhead),
      durationSec: Math.floor(s.duration),
      hasDuration: s.duration > 0,
    };
  });

  useEffect(() => {
    return store.subscribe((s) => {
      const playheadSec = Math.floor(s.playhead);
      const durationSec = Math.floor(s.duration);
      const hasDuration = s.duration > 0;
      setTimes((prev) =>
        prev.playheadSec === playheadSec &&
        prev.durationSec === durationSec &&
        prev.hasDuration === hasDuration
          ? prev
          : { playheadSec, durationSec, hasDuration },
      );
    });
  }, []);

  return (
    <span className="player-time-readout">
      {mmss(times.playheadSec)} / {times.hasDuration ? mmss(times.durationSec) : '--:--'}
    </span>
  );
};
