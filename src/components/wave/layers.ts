import { useEffect, useMemo, useState } from 'react';
import {
  contributions,
  extractBipolarPeaksFromUrl,
  extractPeaksFromUrl,
  magnitudes as peaksToMagnitudes,
  readPeaks,
} from '../../lib/audio/peaks';
import {
  composeWaveSculpts,
  getTrackOwnSculpt,
  sculptMagnitudes,
  type WaveSculptState,
} from '../../lib/audio/sculpt';
import { synthesizeTrackLayerPeaks } from '../../lib/daw/strudel/peaks';
import type { DAWTrack } from '../../lib/daw/types';

export interface WaveSegment {
  id?: string;
  url?: string;
  startTime: number;
  offset: number;
  duration: number;
}

export interface WaveLayer {
  id: string;
  name: string;
  values: number[];
}

export interface WaveLayersOptions {
  audioUrl?: string;
  customPeaks?: number[];
  interactive: boolean;
  duration: number;
  savedDuration: number;
  timelineDuration?: number;
  segments?: WaveSegment[];
  lanes: DAWTrack[];
  tracks: DAWTrack[];
  masterSculpt?: WaveSculptState;
  visualMasterSculpt: WaveSculptState;
  composedMasterVisualSculpt: WaveSculptState;
  hasAnyLaneSculpt: boolean;
  sectionVolumesVisual: Array<{ region: [number, number]; volume: number }>;
}

export function readMagnitudes(url?: string): number[] {
  const peaks = url ? readPeaks(url, 256) : null;
  return peaks ? peaksToMagnitudes(peaks) : [];
}

export function isSynthLayerActive(
  lane: Pick<DAWTrack, 'type' | 'activeVersionId' | 'clips' | 'sequencerVoices'>,
): boolean {
  return (
    Boolean(lane.activeVersionId && lane.sequencerVoices?.length) ||
    (lane.clips.length === 0 &&
      (lane.type === 'pianoroll' ||
        lane.type === 'sequencer' ||
        lane.type === 'strudel' ||
        lane.type === 'sample'))
  );
}

export function layerValues(
  clips: DAWTrack['clips'],
  duration: number,
  peaks: Array<{ bins: number; rms: Float32Array }>,
): number[] {
  const values = new Array<number>(256).fill(0);
  clips.forEach((clip, index) => {
    const data = peaks[index];
    for (let bin = 0; bin < values.length; bin++) {
      const time = (bin / values.length) * duration;
      if (time < clip.startTime || time >= clip.startTime + clip.duration) continue;
      const position = Math.min(
        data.bins - 1,
        Math.floor(((time - clip.startTime) / clip.duration) * data.bins),
      );
      values[bin] += data.rms[position];
    }
  });
  return values;
}

export function useWaveLayers(options: WaveLayersOptions) {
  const {
    audioUrl,
    customPeaks,
    interactive,
    duration,
    savedDuration,
    timelineDuration,
    segments,
    lanes,
    tracks,
    masterSculpt,
    visualMasterSculpt,
    composedMasterVisualSculpt,
    hasAnyLaneSculpt,
    sectionVolumesVisual,
  } = options;

  const [loadedPeaks, setLoadedPeaks] = useState<number[]>(() =>
    customPeaks?.length ? customPeaks : readMagnitudes(audioUrl),
  );
  const [segmentPeaksMap, setSegmentPeaksMap] = useState<
    Record<string, { peaks: number[]; duration: number }>
  >({});

  useEffect(() => {
    const extraUrls = Array.from(
      new Set(
        (segments ?? [])
          .map((s) => s.url)
          .filter((u): u is string => Boolean(u) && u !== audioUrl),
      ),
    );
    if (extraUrls.length === 0) return;
    let isMounted = true;
    for (const url of extraUrls) {
      const sync = readPeaks(url, 256);
      if (sync) {
        const mags = peaksToMagnitudes(sync);
        setSegmentPeaksMap((prev) =>
          prev[url] ? prev : { ...prev, [url]: { peaks: mags, duration: sync.duration || duration || 60 } },
        );
        continue;
      }
      extractBipolarPeaksFromUrl(url, 256, 0, undefined, 'normal')
        .then((res) => {
          if (!isMounted) return;
          const mags = peaksToMagnitudes(res);
          setSegmentPeaksMap((prev) => ({
            ...prev,
            [url]: { peaks: mags, duration: res.duration || duration || 60 },
          }));
        })
        .catch(() => {});
    }
    return () => {
      isMounted = false;
    };
  }, [segments, audioUrl, duration]);

  useEffect(() => {
    if (customPeaks && customPeaks.length > 0) {
      setLoadedPeaks((prev) => (prev === customPeaks ? prev : customPeaks));
      return;
    }
    const syncPeaks = readMagnitudes(audioUrl);
    setLoadedPeaks((prev) =>
      prev === syncPeaks || (prev.length === 0 && syncPeaks.length === 0) ? prev : syncPeaks,
    );
    if (syncPeaks.length > 0 || !audioUrl) {
      return;
    }

    let isMounted = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const loadPeaks = () => {
      extractPeaksFromUrl(audioUrl, 256, interactive ? 'high' : 'normal')
        .then((p) => {
          if (isMounted && p.length > 0) {
            setLoadedPeaks(p);
          }
        })
        .catch((err) => {
          if (!isMounted) return;
          if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') {
            retryTimer = setTimeout(loadPeaks, 80);
            return;
          }
          console.warn('Peak extraction error:', err);
        });
    };
    loadPeaks();
    return () => {
      isMounted = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [customPeaks, audioUrl, interactive]);

  const laneKey = useMemo(
    () =>
      JSON.stringify(
        lanes.map((lane) => ({
          id: lane.id,
          name: lane.name,
          type: lane.type,
          activeVersionId: lane.activeVersionId,
          clips: lane.clips.map(({ url, offset, duration: clipDur, startTime }) => ({
            url,
            offset,
            duration: clipDur,
            startTime,
          })),
          pianoRollNotes: lane.pianoRollNotes,
          sequencerVoices: lane.sequencerVoices?.map((v) => ({ muted: v.muted, steps: v.steps })),
          strudelCode: lane.strudelCode,
        })),
      ),
    [lanes],
  );
  const sources = useMemo<DAWTrack[]>(() => JSON.parse(laneKey), [laneKey]);

  const storedLayers = useMemo<WaveLayer[]>(
    () =>
      duration > 0
        ? sources.flatMap((lane) => {
            if (isSynthLayerActive(lane)) {
              return [{ id: lane.id, name: lane.name, values: synthesizeTrackLayerPeaks(lane, 256) }];
            }
            const peaks = lane.clips.map((clip) =>
              readPeaks(
                clip.url,
                Math.max(1, Math.ceil((clip.duration / duration) * 256)),
                clip.offset,
                clip.duration,
              ),
            );
            return peaks.every((peak) => peak !== null)
              ? [{ id: lane.id, name: lane.name, values: layerValues(lane.clips, duration, peaks) }]
              : [];
          })
        : [],
    [sources, duration],
  );

  const [loadedLayers, setLayers] = useState<{
    key: string;
    duration: number;
    values: WaveLayer[];
  } | null>(null);

  const rawLayers =
    loadedLayers?.key === laneKey && loadedLayers.duration === duration
      ? loadedLayers.values
      : storedLayers;

  const rawLayerSculptsKey = useMemo(
    () =>
      JSON.stringify(
        rawLayers.map((layer) => {
          const laneTrack = tracks.find((t) => t.id === layer.id);
          return getTrackOwnSculpt(laneTrack) ?? null;
        }),
      ),
    [rawLayers, tracks],
  );

  const layers = useMemo<WaveLayer[]>(() => {
    const laneSculpts = JSON.parse(rawLayerSculptsKey) as Array<WaveSculptState | null>;
    return rawLayers.map((layer, idx) => {
      const laneSculpt = laneSculpts[idx] ?? undefined;
      const composedSculpt = composeWaveSculpts(masterSculpt, laneSculpt);
      return {
        ...layer,
        values: sculptMagnitudes(layer.values, composedSculpt),
      };
    });
  }, [rawLayers, rawLayerSculptsKey, masterSculpt]);

  useEffect(() => {
    let current = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    if (!sources.length || duration <= 0 || storedLayers.length === sources.length) return;
    const loadIsolatedLayers = () => {
      Promise.all(
        sources.map(async (lane) => {
          if (isSynthLayerActive(lane)) {
            return { id: lane.id, name: lane.name, values: synthesizeTrackLayerPeaks(lane, 256) };
          }
          const peaks = await Promise.all(
            lane.clips.map((clip) =>
              extractBipolarPeaksFromUrl(
                clip.url,
                Math.max(1, Math.ceil((clip.duration / duration) * 256)),
                clip.offset,
                clip.duration,
              ),
            ),
          );
          return { id: lane.id, name: lane.name, values: layerValues(lane.clips, duration, peaks) };
        }),
      )
        .then((result) => {
          if (current) setLayers({ key: laneKey, duration, values: result });
        })
        .catch((error) => {
          if (!current) return;
          if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError') {
            retryTimer = setTimeout(loadIsolatedLayers, 80);
            return;
          }
          console.error('Could not load isolated waveforms:', error);
        });
    };
    loadIsolatedLayers();
    return () => {
      current = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [sources, laneKey, duration, storedLayers.length]);

  const sourcePeaks = customPeaks && customPeaks.length > 0 ? customPeaks : loadedPeaks;
  const sourcePeakDuration = useMemo(() => {
    if (!audioUrl) return 0;
    const p = readPeaks(audioUrl, 256);
    return p && p.duration > 0 ? p.duration : 0;
  }, [audioUrl, loadedPeaks]);

  const rawActivePeaks = useMemo(() => {
    if (!interactive && (!segments || segments.length === 0)) {
      return sourcePeaks;
    }
    const baseDuration =
      sourcePeakDuration > 0
        ? sourcePeakDuration
        : savedDuration > 0
          ? savedDuration
          : duration > 0
            ? duration
            : 60;
    if (segments !== undefined && baseDuration > 0 && duration > 0) {
      if (segments.length === 0) {
        return new Array<number>(Math.max(1, sourcePeaks.length || 256)).fill(0);
      }
      if (
        segments.length === 1 &&
        segments[0].startTime === 0 &&
        segments[0].offset === 0 &&
        segments[0].duration >= baseDuration &&
        (!segments[0].url || segments[0].url === audioUrl) &&
        (timelineDuration === undefined || duration <= baseDuration)
      ) {
        return sourcePeaks;
      }
      const binLen = Math.max(256, sourcePeaks.length);
      return Array.from({ length: binLen }, (_, index) => {
        const time = (index / binLen) * duration;
        const seg = segments.find((s) => time >= s.startTime && time < s.startTime + s.duration);
        if (!seg) return 0;
        const sourceTime = seg.offset + (time - seg.startTime);
        if (seg.url && seg.url !== audioUrl && segmentPeaksMap[seg.url]) {
          const entry = segmentPeaksMap[seg.url];
          const segBase = entry.duration > 0 ? entry.duration : baseDuration;
          return sourceTime < segBase && entry.peaks.length > 0
            ? entry.peaks[Math.min(entry.peaks.length - 1, Math.floor((sourceTime / segBase) * entry.peaks.length))]
            : 0;
        }
        return sourceTime < baseDuration && sourcePeaks.length > 0
          ? sourcePeaks[Math.min(sourcePeaks.length - 1, Math.floor((sourceTime / baseDuration) * sourcePeaks.length))]
          : 0;
      });
    }
    if (timelineDuration === undefined || duration <= baseDuration) return sourcePeaks;
    return sourcePeaks.map((_, index) => {
      const time = (index / sourcePeaks.length) * duration;
      return time < baseDuration
        ? sourcePeaks[Math.min(sourcePeaks.length - 1, Math.floor((time / baseDuration) * sourcePeaks.length))]
        : 0;
    });
  }, [interactive, sourcePeaks, segments, audioUrl, segmentPeaksMap, timelineDuration, duration, savedDuration, sourcePeakDuration]);

  const activePeaks = useMemo(() => {
    if (!interactive) {
      return rawActivePeaks;
    }
    if (!hasAnyLaneSculpt) {
      return sculptMagnitudes(rawActivePeaks, visualMasterSculpt, sectionVolumesVisual);
    }
    if (rawLayers.length > 0 && rawActivePeaks.length > 0) {
      const masterOnlyPeaks = sculptMagnitudes(rawActivePeaks, visualMasterSculpt, sectionVolumesVisual);
      const masterOnlyLayers = rawLayers.map((layer) => sculptMagnitudes(layer.values, masterSculpt));
      return masterOnlyPeaks.map((peak, i) => {
        let baseSum = 0;
        let sculptedSum = 0;
        for (let k = 0; k < rawLayers.length; k++) {
          baseSum += masterOnlyLayers[k]?.[i] ?? 0;
          sculptedSum += layers[k]?.values[i] ?? 0;
        }
        if (baseSum <= 1e-4) return peak;
        const ratio = Math.max(0, Math.min(2.5, sculptedSum / baseSum));
        return Math.min(1.52, Math.max(0, peak * ratio));
      });
    }
    return sculptMagnitudes(rawActivePeaks, composedMasterVisualSculpt, sectionVolumesVisual);
  }, [
    interactive,
    rawActivePeaks,
    visualMasterSculpt,
    sectionVolumesVisual,
    hasAnyLaneSculpt,
    rawLayers,
    masterSculpt,
    layers,
    composedMasterVisualSculpt,
  ]);

  const boundaries = useMemo(() => {
    if (!layers.length) return [];
    const hasAudioStems = sources.some((s) => s.type === 'stem' && s.clips.length > 0);
    if (!hasAudioStems) {
      const baseMaster = activePeaks.map((p) => Math.max(0.24, p * 0.65));
      return contributions(activePeaks, [baseMaster, ...layers.map((layer) => layer.values)]).slice(1);
    }
    return contributions(activePeaks, layers.map((layer) => layer.values));
  }, [activePeaks, layers, sources]);

  return { rawActivePeaks, activePeaks, layers, boundaries };
}
