import { useCallback, useMemo } from 'react';
import { useDawStore } from '@/lib/daw/store';
import type { DAWTrack } from '@/lib/daw/types';

export interface TargetTrackState {
  track: DAWTrack | undefined;
  channels: DAWTrack[];
  isMaster: boolean;
  cycleTargetTrack: () => void;
  canCycle: boolean;
}

export function useTargetTrack(explicitTrack?: DAWTrack): TargetTrackState {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);

  const channels = useMemo(() => {
    const master = tracks.find((t) => t.id === 'master');
    if (!master) return tracks;
    return [master, ...tracks.filter((t) => t.id !== 'master')];
  }, [tracks]);

  const track = useMemo(
    () =>
      explicitTrack ??
      channels.find((t) => t.id === selectedTrackId) ??
      channels[0],
    [explicitTrack, channels, selectedTrackId],
  );

  const isMaster = Boolean(track && track.id === 'master');

  const cycleTargetTrack = useCallback(() => {
    if (!track || channels.length <= 1) return;
    const idx = channels.findIndex((t) => t.id === track.id);
    const next = channels[(idx + 1) % channels.length];
    if (next) setSelectedTrackId(next.id);
  }, [track, channels, setSelectedTrackId]);

  return {
    track,
    channels,
    isMaster,
    cycleTargetTrack,
    canCycle: channels.length > 1,
  };
}
