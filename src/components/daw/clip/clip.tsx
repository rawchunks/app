import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { encodeDeviceParams } from '@rawchunks/dsp';
import { toast } from 'sonner';
import { colorAlpha, readPluginPalette, resolveLaneToken, tokenColor } from '@/components/daw/theme';
import {
  drawGhostEnvelope,
  drawHoverRing,
  drawSculptCurve,
  waveColors,
} from '@/components/wave/draw';
import { GESTURE_CONFIG } from '@/components/wave/gestures';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { useCoarse, useSize } from '@/hooks/use-viewport';
import { getDecodedAudioBuffer } from '@/lib/audio/fetch';
import {
  extractBipolarPeaksFromUrl,
  readPeaks,
  type BipolarPeaks,
} from '@/lib/audio/peaks';
import {
  CURVE_WARP_FACTOR,
  composeWaveSculpts,
  getTrackOwnSculpt,
  resolveCurveNodePositions,
  sculptWaveLod,
  type GranularPeakAnchor,
} from '@/lib/audio/sculpt';
import {
  clampClipFades,
  evaluateFadeGain,
  timelineToSourceSec,
} from '@/lib/daw/clips';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { detectTempoAndBeats } from '@/lib/daw/neural';
import { detectTransientSlices } from '@/lib/daw/stretch';
import { bindWheel } from '@/lib/dom/wheel';
import { getSpectrogram, requestSpectrogram } from '@/lib/daw/render/gl';
import { createWaveRenderer, type GpuWaveRenderer } from '@/lib/daw/render/gpu';
import {
  buildWavePyramid,
  buildWavePyramidFromPeaks,
  drawAutomationOverlay,
  getWavePyramid,
  selectWaveLod,
  type WavePyramid,
} from '@/lib/daw/render/wave';
import { formatTimecode, secondsPerBar, snapSeconds } from '@/lib/daw/snap';
import { beginHistoryGesture, endHistoryGesture, useDawStore } from '@/lib/daw/store';
import { synthesizeTrackLayerPeaks } from '@/lib/daw/strudel/peaks';
import {
  DEFAULT_WAVE_SCULPT,
  createDefaultDevice,
  isIdentityWaveSculpt,
  type AutomationLane,
  type ClipGainPoint,
  type DAWClip,
  type DAWTrack,
  type DeviceKind,
  type FadeCurve,
  type SpectralMode,
  type WaveSculptState,
} from '@/lib/daw/types';
import {
  SPEC_MIN_HZ,
  buildAutoWarpMarkers,
  clipCacheKey,
  clipGainDbToY,
  clipSpectrogramKey,
  computeBezierMidpointHandles,
  computeClipWindowFracs,
  drawAutoCrossfades,
  drawBezierMidpointHandles,
  drawMasterCompositeLayers,
  drawPositionedClip,
  drawSpectralOverlay,
  executeSpectralSurgery,
  findClipAtTime,
  formatClipGainDb,
  getPhaseLockedGroupIds,
  nextFadeCurve,
  renderWarpedClipCache,
  yRatioToHz,
  yToClipGainDb,
  type MasterBaseLayer,
  type MasterCompositeLayer,
  type SpectralBrushStroke,
  type SpectralDraft,
  type SpectralLassoPoint,
  type StageTool,
} from './stage';

export {
  buildAutoWarpMarkers,
  executeSpectralSurgery,
  renderWarpedClipCache,
  type SpectralDraft,
  type StageTool,
};

const HOLD_SELECT_MS = 220;

const CLIP_FX_CATALOG: ReadonlyArray<{ kind: DeviceKind; label: string; short: string }> = [
  { kind: 'eq', label: '8-Band EQ', short: 'EQ' },
  { kind: 'comp', label: 'Dynamics Comp', short: 'COMP' },
  { kind: 'saturator', label: 'Tape Saturator', short: 'SAT' },
  { kind: 'exciter', label: 'Harmonic Exciter', short: 'AIR' },
  { kind: 'filter', label: 'Multimode Filter', short: 'FILT' },
  { kind: 'delay', label: 'Tempo Delay', short: 'DLY' },
  { kind: 'reverb', label: 'Hall Reverb', short: 'REV' },
];

export interface StageWaveProps {
  songId: string;
  track?: DAWTrack;
  trackId: string;
  clip?: DAWClip;
  clips?: readonly DAWClip[];
  audioUrl?: string;
  totalDuration: number;
  viewStart: number;
  viewEnd: number;
  color: string;
  rmsColor?: string;
  compositeTracks?: readonly DAWTrack[];
  selectedTrackId?: string;
  stereoSplit?: boolean;
  spectralMode?: SpectralMode;
  stageTool?: StageTool;
  isFocused?: boolean;
  showAutomation?: boolean;
  automationLane?: AutomationLane | null;
  interactive?: boolean;
  readOnly?: boolean;
  frozen?: boolean;
  guideAnchor?: string;
  spectralDraft?: SpectralDraft | null;
  spectralRevision?: number;
  combHarmonics?: number;
  onSpectralDraftChange?: (draft: SpectralDraft | null) => void;
  onSpectralApplied?: () => void;
  onSelectTrack?: () => void;
  onSeek?: (sec: number) => void;
  onClearActiveExtracted?: () => void;
  onZoomWheel?: (deltaY: number, anchorRatio: number) => void;
}

function peaksToPyramid(id: string, peaks: BipolarPeaks, duration: number): WavePyramid {
  const n = peaks.bins;
  const mins = new Float32Array(n);
  const maxs = new Float32Array(n);
  const rms = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    mins[i] = peaks.mins[i];
    maxs[i] = peaks.maxs[i];
    rms[i] = Math.max(Math.abs(peaks.mins[i]), Math.abs(peaks.maxs[i])) * 0.62;
  }
  return buildWavePyramidFromPeaks(id, mins, maxs, rms, duration);
}

function resolveAnchorCanvasY(anchor: GranularPeakAnchor, heightPx: number): number {
  const midY = heightPx * 0.5;
  const sign = anchor.polarity === 'lower' ? 1 : -1;
  const ampFrac = Math.min(0.44, Math.max(0.12, 0.24 + (anchor.gainDb / 36) * 0.2));
  return Math.max(5, Math.min(heightPx - 5, midY + sign * ampFrac * heightPx));
}

function resolveCurveNodeCanvasY(gainDb: number, heightPx: number): number {
  const midY = heightPx * 0.5;
  const ampScale = midY * 0.78;
  return Math.max(5, Math.min(heightPx - 5, midY - (gainDb / 18) * ampScale));
}

export const StageWave: React.FC<StageWaveProps> = ({
  track,
  trackId,
  clip,
  clips: clipsProp,
  audioUrl,
  totalDuration,
  viewStart,
  viewEnd,
  color,
  rmsColor,
  compositeTracks,
  selectedTrackId,
  stereoSplit = false,
  spectralMode = 'wave',
  stageTool = 'select',
  isFocused = false,
  showAutomation = false,
  automationLane = null,
  interactive = true,
  readOnly = false,
  frozen = false,
  guideAnchor,
  spectralDraft: controlledSpectralDraft,
  spectralRevision = 0,
  combHarmonics = 8,
  onSpectralDraftChange,
  onSelectTrack,
  onSeek,
  onClearActiveExtracted,
  onZoomWheel,
}) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const gpuCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const gpuRendererRef = useRef<GpuWaveRenderer | null>(null);
  const specRequestedRef = useRef<Set<string>>(new Set());
  const fxBtnAnchorRef = useRef<HTMLButtonElement | null>(null);
  const { width: cssW, height: cssH } = useSize(wrapRef);
  const isCoarse = useCoarse();

  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const snapToGrid = useDawStore((s) => s.snapToGrid);
  const gridSnap = useDawStore((s) => s.gridSnap);
  const spectralTool = useDawStore((s) => s.spectralTool);
  const spectralBrushSize = useDawStore((s) => s.spectralBrushSize);
  const setSelection = useDawStore((s) => s.setSelection);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setAutomationPoint = useDawStore((s) => s.setAutomationPoint);
  const setAutomationPointCurve = useDawStore((s) => s.setAutomationPointCurve);
  const removeAutomationPoint = useDawStore((s) => s.removeAutomationPoint);
  const updateClip = useDawStore((s) => s.updateClip);
  const updateClipFades = useDawStore((s) => s.updateClipFades);
  const updateClipGainPan = useDawStore((s) => s.updateClipGainPan);
  const splitClipAt = useDawStore((s) => s.splitClipAt);
  const slipClipContent = useDawStore((s) => s.slipClipContent);
  const setClipWarpMarkers = useDawStore((s) => s.setClipWarpMarkers);
  const setClipWarpMode = useDawStore((s) => s.setClipWarpMode);
  const upsertClipWarpMarker = useDawStore((s) => s.upsertClipWarpMarker);
  const removeClipWarpMarker = useDawStore((s) => s.removeClipWarpMarker);
  const sculptMode = useDawStore((s) => s.sculptMode);
  const abCompareOriginal = useDawStore((s) => s.abCompareOriginal);
  const masterSculpt = useDawStore((s) =>
    trackId === 'master' ? undefined : getTrackOwnSculpt(s.tracks.find((t) => t.id === 'master')),
  );
  const sectionEdits = useDawStore((s) => (trackId === 'master' ? s.sectionEdits : undefined));
  const updateTrackSculpt = useDawStore((s) => s.updateTrackSculpt);
  const updateClipSculpt = useDawStore((s) => s.updateClipSculpt);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const safeDur = Math.max(totalDuration, 1);
  const isClipLocked = Boolean(frozen || readOnly || track?.frozen);

  const stageClips = useMemo<DAWClip[]>(() => {
    const raw =
      clipsProp && clipsProp.length > 0
        ? [...clipsProp]
        : track?.clips && track.clips.length > 0
          ? [...track.clips]
          : clip
            ? [clip]
            : [];

    if (raw.length > 0) {
      const hasTakeLanes = Boolean(track?.takeLanes && track.takeLanes.length > 0);
      const filtered = hasTakeLanes ? raw.filter((c) => !c.takeLaneId || !c.muted) : raw;
      return (filtered.length > 0 ? filtered : raw).sort((a, b) => a.startTime - b.startTime);
    }

    const fallbackUrl = audioUrl || track?.originalUrl || '';
    if (
      fallbackUrl ||
      track?.type === 'pianoroll' ||
      track?.type === 'sequencer' ||
      track?.type === 'strudel'
    ) {
      return [
        {
          id: `clip-${trackId}`,
          name: track?.name || trackId,
          url: fallbackUrl,
          startTime: 0,
          offset: 0,
          duration: safeDur,
        },
      ];
    }
    return [];
  }, [clipsProp, track?.clips, track?.takeLanes, track?.originalUrl, track?.type, track?.name, clip, audioUrl, trackId, safeDur]);

  const [pyramidsByKey, setPyramidsByKey] = useState<Record<string, WavePyramid>>({});
  const [localSpectralDraft, setLocalSpectralDraft] = useState<SpectralDraft | null>(null);
  const [specRev, setSpecRev] = useState(0);
  const [hoveredClipId, setHoveredClipId] = useState<string | null>(null);
  const [splitGuideSec, setSplitGuideSec] = useState<number | null>(null);
  const [activeCurvePointId, setActiveCurvePointId] = useState<string | null>(null);
  const [activeWarpMarkerId, setActiveWarpMarkerId] = useState<string | null>(null);
  const [activeGainEnv, setActiveGainEnv] = useState<{ clipId: string; index: number } | null>(null);
  const [fxPopoverClipId, setFxPopoverClipId] = useState<string | null>(null);
  const [selectedClipFxKind, setSelectedClipFxKind] = useState<DeviceKind>('eq');
  const [slipPreview, setSlipPreview] = useState<{ clipId: string; deltaSec: number } | null>(null);
  const [activeFadeDrag, setActiveFadeDrag] = useState<{
    clipId: string;
    side: 'in' | 'out';
    label: string;
  } | null>(null);
  const [activeSculptNodeId, setActiveSculptNodeId] = useState<string | null>(null);
  const [activeSculptAnchorId, setActiveSculptAnchorId] = useState<string | null>(null);
  const [heldSculptAnchor, setHeldSculptAnchor] = useState<{
    clipId: string;
    ratio: number;
    peakY: number;
  } | null>(null);
  const [hoverSculptPeak, setHoverSculptPeak] = useState<{
    clipId: string;
    ratio: number;
    peakY: number;
    polarity: 'both' | 'upper' | 'lower';
    overCircle: boolean;
  } | null>(null);
  const brushStrokesRef = useRef<SpectralBrushStroke[]>([]);
  const lassoPointsRef = useRef<SpectralLassoPoint[]>([]);

  const resolveClipOwnSculpt = useCallback(
    (c: DAWClip): WaveSculptState => {
      if (c.sculpt && !isIdentityWaveSculpt(c.sculpt)) return c.sculpt;
      if (track?.sculpt && !isIdentityWaveSculpt(track.sculpt)) return track.sculpt;
      return DEFAULT_WAVE_SCULPT;
    },
    [track?.sculpt],
  );

  const resolveClipEffectiveSculpt = useCallback(
    (c: DAWClip): WaveSculptState | undefined => {
      if (abCompareOriginal) return undefined;
      const own =
        c.sculpt && !isIdentityWaveSculpt(c.sculpt)
          ? c.sculpt
          : track?.sculpt && !isIdentityWaveSculpt(track.sculpt)
            ? track.sculpt
            : undefined;
      if (trackId === 'master') {
        let composed: WaveSculptState | undefined = own;
        if (sectionEdits) {
          for (const edit of sectionEdits) {
            if (edit.sculpt && !isIdentityWaveSculpt(edit.sculpt)) {
              composed = composeWaveSculpts(composed, edit.sculpt);
            }
          }
        }
        return composed && !isIdentityWaveSculpt(composed) ? composed : undefined;
      }
      const composed = composeWaveSculpts(masterSculpt, own);
      return composed && !isIdentityWaveSculpt(composed) ? composed : undefined;
    },
    [abCompareOriginal, track?.sculpt, trackId, sectionEdits, masterSculpt],
  );

  const commitClipOrTrackSculpt = useCallback(
    (targetClip: DAWClip, patch: Partial<WaveSculptState>) => {
      if (stageClips.length > 1) {
        updateClipSculpt(trackId, targetClip.id, patch);
      } else {
        updateTrackSculpt(trackId, patch);
      }
    },
    [stageClips.length, trackId, updateClipSculpt, updateTrackSculpt],
  );

  const effectiveRev = spectralRevision;
  const activeDraft =
    controlledSpectralDraft !== undefined
      ? controlledSpectralDraft?.trackId === trackId
        ? controlledSpectralDraft
        : null
      : localSpectralDraft;

  const setDraft = useCallback(
    (next: SpectralDraft | null) => {
      if (onSpectralDraftChange) {
        onSpectralDraftChange(next);
      } else {
        setLocalSpectralDraft(next);
      }
    },
    [onSpectralDraftChange],
  );

  // Sync persisted clip gain envelopes directly to the audio engine placement slots
  useEffect(() => {
    for (const c of stageClips) {
      if (c.gainEnvelope && c.gainEnvelope.length > 0) {
        dawEngine.setPlacementGainEnvelope(trackId, c.id, c.gainEnvelope);
      }
    }
  }, [trackId, stageClips]);

  // Initialize hardware-accelerated waveform renderer for full-track single clips
  useEffect(() => {
    const gpuCanvas = gpuCanvasRef.current;
    if (!gpuCanvas || typeof window === 'undefined') return;
    const renderer = createWaveRenderer(gpuCanvas);
    gpuRendererRef.current = renderer;
    void renderer.init().catch((err) => {
      console.warn('[clip] GPU waveform renderer init failed', err);
    });
    return () => {
      renderer.dispose();
      gpuRendererRef.current = null;
    };
  }, []);

  const trackType = track?.type;
  const trackPianoNotes = track?.pianoRollNotes;
  const trackSeqVoices = track?.sequencerVoices;
  const trackStrudelCode = track?.strudelCode;
  const trackRef = useRef(track);
  trackRef.current = track;

  const clipsSig = useMemo(
    () =>
      stageClips
        .map((c) => `${c.id}|${c.opfsKey || ''}|${c.url}|${(c.offset || 0).toFixed(2)}|${(c.duration || 0).toFixed(2)}`)
        .join(';'),
    [stageClips],
  );

  // Hydrate stereo/mono WavePyramids for every clip on this track
  useEffect(() => {
    let cancelled = false;

    const commitPyramid = (key: string, pyr: WavePyramid) => {
      if (cancelled) return;
      setPyramidsByKey((prev) => (prev[key] === pyr ? prev : { ...prev, [key]: pyr }));
    };

    for (const c of stageClips) {
      const key = clipCacheKey(trackId, c, stereoSplit, effectiveRev);
      const cached = getWavePyramid(key);
      if (cached && (!stereoSplit || cached.stereo)) {
        commitPyramid(key, cached);
        continue;
      }

      const decoded = dawEngine.getClipAudioBuffer(trackId, c.id) ?? c.buffer;
      if (decoded && decoded.length > 0) {
        const left = decoded.getChannelData(0);
        const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : undefined;
        const built = buildWavePyramid(
          key,
          left,
          right,
          decoded.duration || c.duration || safeDur,
          decoded.sampleRate || 48000,
        );
        commitPyramid(key, built);
        continue;
      }

      if (c.url) {
        const mem = readPeaks(c.url, 512, c.offset || 0, c.duration || safeDur);
        if (mem) {
          commitPyramid(key, peaksToPyramid(key, mem, c.duration || safeDur));
        }
        void extractBipolarPeaksFromUrl(c.url, 1024, c.offset || 0, c.duration || safeDur)
          .then((peaks) => {
            if (cancelled || !peaks || peaks.bins <= 0) return;
            const postBuf = dawEngine.getClipAudioBuffer(trackId, c.id);
            if (postBuf && postBuf.length > 0) {
              const l = postBuf.getChannelData(0);
              const r = postBuf.numberOfChannels > 1 ? postBuf.getChannelData(1) : undefined;
              commitPyramid(
                key,
                buildWavePyramid(
                  key,
                  l,
                  r,
                  postBuf.duration || c.duration || safeDur,
                  postBuf.sampleRate || 48000,
                ),
              );
            } else {
              commitPyramid(key, peaksToPyramid(key, peaks, c.duration || safeDur));
            }
          })
          .catch((err) => {
            console.warn('[clip] waveform peak extraction failed', err);
          });
      } else if (
        trackRef.current &&
        (trackType === 'pianoroll' || trackType === 'sequencer' || trackType === 'strudel')
      ) {
        const synthVals = synthesizeTrackLayerPeaks(trackRef.current, 256);
        if (synthVals.length > 0) {
          const n = synthVals.length;
          const mins = new Float32Array(n);
          const maxs = new Float32Array(n);
          const rms = new Float32Array(n);
          for (let i = 0; i < n; i++) {
            const v = synthVals[i] || 0;
            maxs[i] = v;
            mins[i] = -v;
            rms[i] = v * 0.62;
          }
          commitPyramid(key, buildWavePyramidFromPeaks(key, mins, maxs, rms, safeDur));
        }
      }
    }

    return () => {
      cancelled = true;
    };
  }, [
    clipsSig,
    stageClips,
    trackId,
    safeDur,
    stereoSplit,
    effectiveRev,
    trackType,
    trackPianoNotes,
    trackSeqVoices,
    trackStrudelCode,
    bpm,
  ]);

  const compositeTracksRef = useRef(compositeTracks);
  compositeTracksRef.current = compositeTracks;

  const compositeSig = useMemo(() => {
    if (trackId !== 'master' || !compositeTracks || compositeTracks.length === 0) return '';
    return compositeTracks
      .map((t) => {
        const c = t.clips[0];
        const vol = (t.mixer?.volume ?? t.volume ?? 1).toFixed(2);
        const muted = t.mixer?.muted ?? t.muted ? '1' : '0';
        const solo = t.mixer?.solo ?? t.solo ? '1' : '0';
        return `${t.id}:${t.type}:${c?.id || ''}:${c?.opfsKey || c?.url || ''}:${(c?.offset || 0).toFixed(2)}:${(c?.duration || 0).toFixed(2)}:${vol}:${muted}:${solo}:${t.pianoRollNotes?.length || 0}:${t.strudelCode?.length || 0}`;
      })
      .join('|');
  }, [trackId, compositeTracks]);

  // Hydrate stem pyramids for jewel-toned Master multi-stem composite rendering
  useEffect(() => {
    if (trackId !== 'master' || !compositeSig) return;
    const stems = compositeTracksRef.current ?? [];
    if (stems.length === 0) return;
    let cancelled = false;

    const commitPyramid = (key: string, pyr: WavePyramid) => {
      if (cancelled) return;
      setPyramidsByKey((prev) => (prev[key] === pyr ? prev : { ...prev, [key]: pyr }));
    };

    for (const st of stems) {
      const primaryClip: DAWClip =
        st.clips[0] ?? {
          id: `clip-${st.id}`,
          name: st.name || st.id,
          url: st.originalUrl || '',
          startTime: 0,
          offset: 0,
          duration: safeDur,
        };
      const key = clipCacheKey(st.id, primaryClip, false, effectiveRev);
      const cached = getWavePyramid(key);
      if (cached) {
        commitPyramid(key, cached);
        continue;
      }

      const decoded = dawEngine.getClipAudioBuffer(st.id, primaryClip.id) ?? primaryClip.buffer;
      if (decoded && decoded.length > 0) {
        const left = decoded.getChannelData(0);
        const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : undefined;
        commitPyramid(
          key,
          buildWavePyramid(
            key,
            left,
            right,
            decoded.duration || primaryClip.duration || safeDur,
            decoded.sampleRate || 48000,
          ),
        );
        continue;
      }

      if (primaryClip.url) {
        const mem = readPeaks(primaryClip.url, 512, primaryClip.offset || 0, primaryClip.duration || safeDur);
        if (mem) {
          commitPyramid(key, peaksToPyramid(key, mem, primaryClip.duration || safeDur));
        }
        void extractBipolarPeaksFromUrl(
          primaryClip.url,
          1024,
          primaryClip.offset || 0,
          primaryClip.duration || safeDur,
        )
          .then((peaks) => {
            if (cancelled || !peaks || peaks.bins <= 0) return;
            const postBuf = dawEngine.getClipAudioBuffer(st.id, primaryClip.id);
            if (postBuf && postBuf.length > 0) {
              const l = postBuf.getChannelData(0);
              const r = postBuf.numberOfChannels > 1 ? postBuf.getChannelData(1) : undefined;
              commitPyramid(
                key,
                buildWavePyramid(
                  key,
                  l,
                  r,
                  postBuf.duration || primaryClip.duration || safeDur,
                  postBuf.sampleRate || 48000,
                ),
              );
            } else {
              commitPyramid(key, peaksToPyramid(key, peaks, primaryClip.duration || safeDur));
            }
          })
          .catch((err) => {
            console.warn('[clip] composite stem peak extraction failed', err);
          });
      } else if (st.type === 'pianoroll' || st.type === 'sequencer' || st.type === 'strudel') {
        const synthVals = synthesizeTrackLayerPeaks(st, 256);
        if (synthVals.length > 0) {
          const n = synthVals.length;
          const mins = new Float32Array(n);
          const maxs = new Float32Array(n);
          const rms = new Float32Array(n);
          for (let i = 0; i < n; i++) {
            const v = synthVals[i] || 0;
            maxs[i] = v;
            mins[i] = -v;
            rms[i] = v * 0.62;
          }
          commitPyramid(key, buildWavePyramidFromPeaks(key, mins, maxs, rms, safeDur));
        }
      }
    }

    return () => {
      cancelled = true;
    };
  }, [trackId, compositeSig, safeDur, effectiveRev, bpm]);

  const compositeLayers = useMemo<MasterCompositeLayer[]>(() => {
    if (trackId !== 'master' || spectralMode !== 'wave' || !compositeTracks || compositeTracks.length === 0) {
      return [];
    }
    const out: MasterCompositeLayer[] = [];
    const masterComposedSculpt = abCompareOriginal
      ? undefined
      : (() => {
          let composed = getTrackOwnSculpt(track);
          if (sectionEdits) {
            for (const edit of sectionEdits) {
              if (edit.sculpt && !isIdentityWaveSculpt(edit.sculpt)) {
                composed = composeWaveSculpts(composed, edit.sculpt);
              }
            }
          }
          return composed && !isIdentityWaveSculpt(composed) ? composed : undefined;
        })();
    for (const st of compositeTracks) {
      const primaryClip: DAWClip =
        st.clips[0] ?? {
          id: `clip-${st.id}`,
          name: st.name || st.id,
          url: st.originalUrl || '',
          startTime: 0,
          offset: 0,
          duration: safeDur,
        };
      const key = clipCacheKey(st.id, primaryClip, false, effectiveRev);
      const pyr = pyramidsByKey[key] ?? getWavePyramid(key) ?? null;
      if (!pyr) continue;
      const resolvedCol = tokenColor(resolveLaneToken(st.stemType || st.name || st.type));
      const stemOwnSculpt =
        primaryClip.sculpt && !isIdentityWaveSculpt(primaryClip.sculpt)
          ? primaryClip.sculpt
          : getTrackOwnSculpt(st);
      const layerSculpt = abCompareOriginal
        ? undefined
        : composeWaveSculpts(masterComposedSculpt, stemOwnSculpt);
      out.push({
        track: st,
        clip: primaryClip,
        pyramid: pyr,
        color: resolvedCol.startsWith('#') ? resolvedCol : st.color || resolvedCol,
        sculpt: layerSculpt && !isIdentityWaveSculpt(layerSculpt) ? layerSculpt : undefined,
      });
    }
    return out;
  }, [trackId, spectralMode, compositeTracks, safeDur, effectiveRev, pyramidsByKey, abCompareOriginal, track, sectionEdits]);

  const hasCompositeWave = useMemo(
    () => compositeLayers.some((layer) => !(layer.track.mixer?.muted ?? layer.track.muted)),
    [compositeLayers],
  );

  const masterMuted = Boolean(track?.mixer?.muted ?? track?.muted);
  const masterVolume = Math.max(0, Math.min(2, track?.mixer?.volume ?? track?.volume ?? 1));

  const masterBaseLayers = useMemo<MasterBaseLayer[]>(() => {
    if (trackId !== 'master' || spectralMode !== 'wave' || masterMuted) return [];
    const out: MasterBaseLayer[] = [];
    for (const c of stageClips) {
      const key = clipCacheKey(trackId, c, stereoSplit, effectiveRev);
      const pyr = pyramidsByKey[key] ?? getWavePyramid(key) ?? null;
      if (!pyr) continue;
      out.push({ clip: c, pyramid: pyr, sculpt: resolveClipEffectiveSculpt(c) });
    }
    return out;
  }, [trackId, spectralMode, masterMuted, stageClips, stereoSplit, effectiveRev, pyramidsByKey, resolveClipEffectiveSculpt]);

  const singleFullClip = useMemo(() => {
    if (stageClips.length !== 1) return null;
    const only = stageClips[0];
    if (
      only.startTime <= 0.02 &&
      Math.abs(only.offset || 0) <= 0.01 &&
      Math.abs(only.duration - safeDur) <= 0.2 &&
      Math.abs(only.gainDb ?? 0) < 0.05 &&
      !only.muted &&
      !slipPreview
    ) {
      return only;
    }
    return null;
  }, [stageClips, safeDur, slipPreview]);

  const palette = readPluginPalette();
  const primaryRmsColor = rmsColor || colorAlpha(palette.ink, 0.72);

  // Paint hardware base + Multi-Clip 2D Canvas (clips, S-curve fades, crossfades, gain envelopes, warp pins, spectral, Bezier automation)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || cssW <= 0 || cssH <= 0) return;

    const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const livePalette = readPluginPalette();
    const span = Math.max(0.01, viewEnd - viewStart);
    let gpuPaintedBase = false;

    if (!hasCompositeWave && singleFullClip && gpuRendererRef.current) {
      const key = clipCacheKey(trackId, singleFullClip, stereoSplit, effectiveRev);
      const specKey = clipSpectrogramKey(singleFullClip);
      const pyr = pyramidsByKey[key] ?? getWavePyramid(key) ?? null;
      if (pyr) {
        const pyrDur = Math.max(0.01, pyr.duration || safeDur);
        const startFrac = Math.max(0, Math.min(1, viewStart / pyrDur));
        const endFrac = Math.max(startFrac + 0.0001, Math.min(1, viewEnd / pyrDur));
        const visFrac = endFrac - startFrac;
        const rawLod = selectWaveLod(pyr, cssW, visFrac);
        const effSculpt = resolveClipEffectiveSculpt(singleFullClip);
        const { startFrac: clipStartFrac, endFrac: clipEndFrac } = computeClipWindowFracs(
          singleFullClip,
          pyrDur,
        );
        const lod =
          effSculpt && !isIdentityWaveSculpt(effSculpt)
            ? sculptWaveLod(rawLod, effSculpt, [clipStartFrac, clipEndFrac])
            : rawLod;
        const spec = pyr.spectrogram ?? getSpectrogram(specKey) ?? getSpectrogram(pyr.id) ?? null;
        if (spec && !pyr.spectrogram) {
          pyr.spectrogram = spec;
        }
        if (!spec && (spectralMode === 'spec' || spectralMode === 'blend') && !specRequestedRef.current.has(specKey)) {
          const decoded = dawEngine.getClipAudioBuffer(trackId, singleFullClip.id) ?? singleFullClip.buffer;
          const runSpecForBuffer = (buf: AudioBuffer) => {
            const gpuComputed = gpuRendererRef.current?.hasComputeStft
              ? gpuRendererRef.current.computeSpectrogramGpu(
                  specKey,
                  buf.getChannelData(0),
                  buf.sampleRate || 48000,
                )
              : false;
            if (gpuComputed) {
              const builtGpu = getSpectrogram(specKey);
              if (builtGpu) {
                pyr.spectrogram = builtGpu;
                setSpecRev((n) => n + 1);
              }
              return;
            }
            void requestSpectrogram(specKey, buf.getChannelData(0), buf.sampleRate || 48000, {
              duration: buf.duration || singleFullClip.duration || pyrDur,
            })
              .then((built) => {
                if (built) {
                  pyr.spectrogram = built;
                  setSpecRev((n) => n + 1);
                }
              })
              .catch((err) => {
                specRequestedRef.current.delete(specKey);
                console.warn('[clip] spectrogram generation failed', err);
              });
          };
          if (decoded && decoded.length > 0) {
            specRequestedRef.current.add(specKey);
            runSpecForBuffer(decoded);
          } else if (singleFullClip.url) {
            specRequestedRef.current.add(specKey);
            void getDecodedAudioBuffer(singleFullClip.url, 'high')
              .then((fetched) => {
                if (fetched && fetched.length > 0) {
                  runSpecForBuffer(fetched);
                } else {
                  specRequestedRef.current.delete(specKey);
                }
              })
              .catch((err) => {
                specRequestedRef.current.delete(specKey);
                console.warn('[clip] on-demand spectrogram audio decode failed', err);
              });
          }
        }
        gpuRendererRef.current.scheduleFrame({
          lod,
          spectrogram: spec,
          spectralMode,
          startFrac,
          endFrac,
          color,
          rmsColor: primaryRmsColor,
          background: livePalette.surface0,
          stereoSplit,
        });
        gpuPaintedBase = true;
      }
    }

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (gpuPaintedBase) {
      ctx.clearRect(0, 0, cssW, cssH);
    } else {
      ctx.fillStyle = livePalette.surface0;
      ctx.fillRect(0, 0, cssW, cssH);
    }

    if (hasCompositeWave) {
      drawMasterCompositeLayers({
        ctx,
        layers: compositeLayers,
        cssW,
        cssH,
        viewStart,
        viewEnd,
        selectedTrackId,
        baseLayers: masterBaseLayers,
        baseColor: color,
        baseRmsColor: primaryRmsColor,
        masterVolume,
      });
    }

    const isMultiClip =
      stageClips.length > 1 ||
      (stageClips.length === 1 &&
        (stageClips[0].startTime > 0.02 || stageClips[0].duration < safeDur - 0.25));

    for (const c of stageClips) {
      const key = clipCacheKey(trackId, c, stereoSplit, effectiveRev);
      const specKey = clipSpectrogramKey(c);
      const pyr = pyramidsByKey[key] ?? getWavePyramid(key) ?? null;
      if ((spectralMode === 'spec' || spectralMode === 'blend') && (!pyr || !pyr.spectrogram)) {
        const cachedSpec = getSpectrogram(specKey) ?? (pyr ? getSpectrogram(pyr.id) : null);
        if (cachedSpec && pyr) {
          pyr.spectrogram = cachedSpec;
        } else if (!specRequestedRef.current.has(specKey)) {
          const decoded = dawEngine.getClipAudioBuffer(trackId, c.id) ?? c.buffer;
          const runClipSpec = (buf: AudioBuffer) => {
            let targetPyr = pyr ?? getWavePyramid(key) ?? null;
            if (!targetPyr) {
              const l = buf.getChannelData(0);
              const r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : undefined;
              targetPyr = buildWavePyramid(key, l, r, buf.duration || c.duration || safeDur, buf.sampleRate || 48000);
              setPyramidsByKey((prev) => (prev[key] === targetPyr ? prev : { ...prev, [key]: targetPyr! }));
            }
            void requestSpectrogram(specKey, buf.getChannelData(0), buf.sampleRate || 48000, {
              duration: buf.duration || c.duration || safeDur,
            })
              .then((built) => {
                if (built && targetPyr) {
                  targetPyr.spectrogram = built;
                  setSpecRev((n) => n + 1);
                }
              })
              .catch((err) => {
                specRequestedRef.current.delete(specKey);
                console.warn('[clip] clip spectrogram generation failed', err);
              });
          };
          if (decoded && decoded.length > 0) {
            specRequestedRef.current.add(specKey);
            runClipSpec(decoded);
          } else if (c.url) {
            specRequestedRef.current.add(specKey);
            void getDecodedAudioBuffer(c.url, 'high')
              .then((fetched) => {
                if (fetched && fetched.length > 0) {
                  runClipSpec(fetched);
                } else {
                  specRequestedRef.current.delete(specKey);
                }
              })
              .catch((err) => {
                specRequestedRef.current.delete(specKey);
                console.warn('[clip] on-demand clip spectrogram decode failed', err);
              });
          }
        }
      }
      const effSculpt = resolveClipEffectiveSculpt(c);
      drawPositionedClip({
        ctx,
        clip: c,
        pyramid: pyr,
        cssW,
        cssH,
        viewStart,
        viewEnd,
        color,
        rmsColor: primaryRmsColor,
        stereoSplit,
        spectralMode,
        drawWaveContent: !gpuPaintedBase && !hasCompositeWave,
        isMultiClip,
        isHovered: hoveredClipId === c.id,
        slipDeltaSec: slipPreview?.clipId === c.id ? slipPreview.deltaSec : 0,
        activeMarkerId: activeWarpMarkerId,
        activeFadeSide: activeFadeDrag?.clipId === c.id ? activeFadeDrag.side : null,
        activeGainEnvIndex: activeGainEnv?.clipId === c.id ? activeGainEnv.index : null,
        sculpt: effSculpt,
      });

      // Subtle non-destructive Wave-Sculpt overlay (ghost envelope, macro curve, peak hover reticle)
      if (spectralMode === 'wave' && !showAutomation && cssH >= 28) {
        const cStart = Math.max(0, c.startTime || 0);
        const cDur = Math.max(0.01, c.duration || 0.01);
        const cEnd = cStart + cDur;
        if (cEnd > viewStart && cStart < viewEnd) {
          const clipX0 = ((cStart - viewStart) / span) * cssW;
          const clipW = Math.max(1, (cDur / span) * cssW);
          const visX0 = Math.max(0, clipX0);
          const visX1 = Math.min(cssW, clipX0 + clipW);
          const visW = Math.max(1, visX1 - visX0);
          const hasEffSculpt = Boolean(effSculpt && !isIdentityWaveSculpt(effSculpt));
          const ownSculpt = resolveClipOwnSculpt(c);
          const hasOwnSculpt = !abCompareOriginal && !isIdentityWaveSculpt(ownSculpt);
          const showCurveOverlay =
            sculptMode === 'curve' &&
            (stageTool === 'sculpt' ||
              activeSculptNodeId !== null ||
              (hasOwnSculpt &&
                ownSculpt.nodes?.some(
                  (n) => Math.abs(n.gainDb) > 0.05 || Math.abs(n.warpOffset) > 0.002,
                )));
          const showGranularOverlay =
            sculptMode === 'granular' &&
            (stageTool === 'sculpt' ||
              activeSculptAnchorId !== null ||
              heldSculptAnchor?.clipId === c.id ||
              hoverSculptPeak?.clipId === c.id ||
              hasOwnSculpt);

          if (hasEffSculpt || showCurveOverlay || showGranularOverlay) {
            const wColors = waveColors();
            ctx.save();
            ctx.beginPath();
            ctx.rect(visX0, 0, visW, cssH);
            ctx.clip();
            ctx.translate(clipX0, 0);

            // Faint dashed ghost outline of unsculpted original waveform
            if (hasEffSculpt && pyr) {
              const pyrDur = pyr.duration > 0 ? pyr.duration : cDur;
              const { startFrac: sFrac, endFrac: eFrac } = computeClipWindowFracs(c, pyrDur);
              const rawLod = selectWaveLod(pyr, Math.min(clipW, 512), eFrac - sFrac);
              const binStart = Math.max(0, Math.floor(sFrac * rawLod.bins));
              const binEnd = Math.max(binStart + 1, Math.min(rawLod.bins, Math.ceil(eFrac * rawLod.bins)));
              const count = Math.min(256, Math.max(2, binEnd - binStart));
              const ghostPeaks = new Float32Array(count);
              const step = (binEnd - binStart) / count;
              for (let i = 0; i < count; i++) {
                const idx = Math.min(rawLod.bins - 1, Math.floor(binStart + i * step));
                const pkL = Math.max(Math.abs(rawLod.maxsL[idx] || 0), Math.abs(rawLod.minsL[idx] || 0));
                const pkR = rawLod.maxsR && rawLod.minsR
                  ? Math.max(Math.abs(rawLod.maxsR[idx] || 0), Math.abs(rawLod.minsR[idx] || 0))
                  : pkL;
                ghostPeaks[i] = Math.max(pkL, pkR);
              }
              drawGhostEnvelope(
                ctx,
                ghostPeaks,
                clipW / Math.max(1, count - 1),
                cssH * 0.5,
                cssH * 0.45,
                wColors,
              );
            }

            if (showCurveOverlay) {
              drawSculptCurve(
                ctx,
                abCompareOriginal ? DEFAULT_WAVE_SCULPT : ownSculpt,
                hasOwnSculpt,
                activeSculptNodeId,
                clipW,
                cssH * 0.5,
                cssH,
                wColors,
              );
            }

            if (showGranularOverlay) {
              const anchors = abCompareOriginal ? [] : (ownSculpt.anchors ?? []);
              for (const anchor of anchors) {
                const ax = anchor.position * clipW;
                const isAct = anchor.id === activeSculptAnchorId;
                const ay = resolveAnchorCanvasY(anchor, cssH);
                ctx.beginPath();
                ctx.arc(ax, ay, isAct ? 5 : 3.5, 0, Math.PI * 2);
                ctx.fillStyle = isAct ? wColors.nodeActive : wColors.curveActive;
                ctx.fill();
                ctx.lineWidth = 1.25;
                ctx.strokeStyle = wColors.waveStroke;
                ctx.stroke();
              }
              if (heldSculptAnchor && heldSculptAnchor.clipId === c.id) {
                const hx = heldSculptAnchor.ratio * clipW;
                const hy = Math.max(5, Math.min(cssH - 5, heldSculptAnchor.peakY));
                ctx.beginPath();
                ctx.arc(hx, hy, 8, 0, Math.PI * 2);
                ctx.strokeStyle = wColors.nodeActive;
                ctx.lineWidth = 1.75;
                ctx.stroke();
                ctx.beginPath();
                ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
                ctx.fillStyle = wColors.nodeActive;
                ctx.fill();
              } else if (hoverSculptPeak && hoverSculptPeak.clipId === c.id) {
                drawHoverRing(
                  ctx,
                  { ratio: hoverSculptPeak.ratio, peakY: hoverSculptPeak.peakY },
                  clipW,
                  wColors,
                );
              }
            }

            ctx.restore();
          }
        }
      }
    }

    if (stageClips.length > 1) {
      drawAutoCrossfades(ctx, stageClips, cssW, cssH, viewStart, viewEnd);
    }

    if (stageTool === 'split' && splitGuideSec !== null && splitGuideSec >= viewStart && splitGuideSec <= viewEnd) {
      const rx = ((splitGuideSec - viewStart) / span) * cssW;
      ctx.strokeStyle = livePalette.accent;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(rx, 0);
      ctx.lineTo(rx, cssH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (spectralMode !== 'wave' && activeDraft) {
      drawSpectralOverlay(ctx, activeDraft, cssW, cssH, viewStart, viewEnd);
    }

    if (showAutomation && automationLane && automationLane.visible) {
      drawAutomationOverlay(
        ctx,
        automationLane,
        cssW,
        cssH,
        viewStart,
        viewEnd,
        cssH >= 48,
      );
      drawBezierMidpointHandles(
        ctx,
        automationLane,
        cssW,
        cssH,
        viewStart,
        viewEnd,
        activeCurvePointId,
      );
    }

    ctx.restore();
  }, [
    stageClips,
    singleFullClip,
    pyramidsByKey,
    trackId,
    safeDur,
    viewStart,
    viewEnd,
    color,
    primaryRmsColor,
    stereoSplit,
    spectralMode,
    effectiveRev,
    specRev,
    stageTool,
    splitGuideSec,
    activeDraft,
    showAutomation,
    automationLane,
    activeCurvePointId,
    activeWarpMarkerId,
    activeGainEnv,
    hoveredClipId,
    slipPreview,
    activeFadeDrag,
    activeSculptNodeId,
    activeSculptAnchorId,
    heldSculptAnchor,
    hoverSculptPeak,
    sculptMode,
    abCompareOriginal,
    resolveClipOwnSculpt,
    resolveClipEffectiveSculpt,
    hasCompositeWave,
    compositeLayers,
    masterBaseLayers,
    masterVolume,
    selectedTrackId,
    cssW,
    cssH,
  ]);

  const dragRef = useRef<
    | { kind: 'auto'; pointerId: number; pointId: string; param: string; rect: DOMRect }
    | {
        kind: 'autoCurve';
        pointerId: number;
        pointId: string;
        param: string;
        startY: number;
        startCurve: number;
        rect: DOMRect;
      }
    | {
        kind: 'gainEnv';
        pointerId: number;
        clipId: string;
        clipStart: number;
        clipDuration: number;
        pointIndex: number;
        rect: DOMRect;
      }
    | {
        kind: 'spectral';
        pointerId: number;
        clipId: string;
        originSec: number;
        originHz: number;
        rect: DOMRect;
        moved: boolean;
      }
    | {
        kind: 'slip';
        pointerId: number;
        clip: DAWClip;
        startX: number;
        rect: DOMRect;
        deltaSec: number;
      }
    | {
        kind: 'warpPin';
        pointerId: number;
        clip: DAWClip;
        markerId: string;
        sourceSec: number;
        rect: DOMRect;
        historyPushed: boolean;
      }
    | {
        kind: 'sculptNode';
        pointerId: number;
        clip: DAWClip;
        nodeId: string;
        startX: number;
        startY: number;
        initialGainDb: number;
        initialWarpOffset: number;
        rect: DOMRect;
        moved: boolean;
        historyPushed: boolean;
      }
    | {
        kind: 'sculptAnchor';
        pointerId: number;
        clip: DAWClip;
        anchorId: string;
        anchorsSnapshot: GranularPeakAnchor[];
        pendingAnchor?: GranularPeakAnchor;
        isNewAnchor: boolean;
        grabSide: number;
        startX: number;
        startY: number;
        initialGainDb: number;
        initialTimeShift: number;
        initialBend: number;
        initialSmash: number;
        initialSmooth: number;
        initialSharpen: number;
        rect: DOMRect;
        moved: boolean;
        historyPushed: boolean;
      }
    | {
        kind: 'selectOrSculpt';
        pointerId: number;
        clip: DAWClip;
        clipRatio: number;
        localY: number;
        originSec: number;
        rawOriginSec: number;
        startX: number;
        startY: number;
        isTouch: boolean;
        shiftKey: boolean;
        rect: DOMRect;
        moved: boolean;
        held: boolean;
      }
    | {
        kind: 'select';
        pointerId: number;
        originSec: number;
        rawOriginSec: number;
        startX: number;
        rect: DOMRect;
        moved: boolean;
        held: boolean;
      }
    | null
  >(null);

  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const windowDragCleanupRef = useRef<(() => void) | null>(null);
  const clickSuppressCleanupRef = useRef<(() => void) | null>(null);
  const handledPointerEventsRef = useRef<WeakSet<Event>>(new WeakSet());
  const dragHandlersRef = useRef<{
    onMove: (e: PointerEvent) => void;
    onUp: (e: PointerEvent) => void;
    onCancel: (e: PointerEvent) => void;
  }>({
    onMove: () => {},
    onUp: () => {},
    onCancel: () => {},
  });

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== null) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  const detachWindowDrag = useCallback(() => {
    windowDragCleanupRef.current?.();
    windowDragCleanupRef.current = null;
  }, []);

  const attachWindowDrag = useCallback(() => {
    detachWindowDrag();
    if (typeof window === 'undefined') return;
    const onMove = (ev: PointerEvent) => dragHandlersRef.current.onMove(ev);
    const onUp = (ev: PointerEvent) => dragHandlersRef.current.onUp(ev);
    const onCancel = (ev: PointerEvent) => dragHandlersRef.current.onCancel(ev);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    windowDragCleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [detachWindowDrag]);

  const pointerHandledClickRef = useRef(false);

  const suppressTrailingClick = useCallback(() => {
    pointerHandledClickRef.current = true;
    clickSuppressCleanupRef.current?.();
    clickSuppressCleanupRef.current = null;
    if (typeof window === 'undefined') return;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      pointerHandledClickRef.current = false;
      window.removeEventListener('click', blockClick, true);
      window.clearTimeout(timerId);
      if (clickSuppressCleanupRef.current === cleanup) {
        clickSuppressCleanupRef.current = null;
      }
    };
    const blockClick = (ev: MouseEvent) => {
      ev.stopPropagation();
      ev.preventDefault();
      cleanup();
    };
    const timerId = window.setTimeout(cleanup, 0);
    window.addEventListener('click', blockClick, true);
    clickSuppressCleanupRef.current = cleanup;
  }, []);

  useEffect(
    () => () => {
      clearHoldTimer();
      detachWindowDrag();
      clickSuppressCleanupRef.current?.();
      clickSuppressCleanupRef.current = null;
    },
    [clearHoldTimer, detachWindowDrag],
  );

  const clientToSec = useCallback(
    (clientX: number, rect: DOMRect, applySnap = false): number => {
      const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
      const raw = viewStart + ratio * Math.max(0.01, viewEnd - viewStart);
      const clamped = Math.max(0, Math.min(safeDur, raw));
      return applySnap
        ? snapSeconds(clamped, bpm, gridSnap, { enabled: snapToGrid, timeSignature })
        : clamped;
    },
    [viewStart, viewEnd, safeDur, bpm, gridSnap, snapToGrid, timeSignature],
  );

  const commitClipGainEnvelope = useCallback(
    (clipId: string, points: ClipGainPoint[]) => {
      if (isClipLocked) return;
      const sorted = [...points].sort((a, b) => a.relSec - b.relSec);
      updateClip(trackId, clipId, { gainEnvelope: sorted });
      dawEngine.setPlacementGainEnvelope(trackId, clipId, sorted);
    },
    [isClipLocked, trackId, updateClip],
  );

  const hitTestClipGainNode = useCallback(
    (clientX: number, clientY: number, rect: DOMRect) => {
      if (rect.width <= 0 || rect.height <= 0) return null;
      const span = Math.max(0.001, viewEnd - viewStart);
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      for (const c of stageClips) {
        const pts = c.gainEnvelope;
        if (!pts || pts.length === 0) continue;
        const sorted = [...pts].sort((a, b) => a.relSec - b.relSec);
        for (let i = 0; i < sorted.length; i++) {
          const pt = sorted[i];
          const px = ((c.startTime + pt.relSec - viewStart) / span) * rect.width;
          const py = clipGainDbToY(pt.gainDb, rect.height);
          if (Math.hypot(localX - px, localY - py) <= 10) {
            return { clip: c, index: i, points: sorted };
          }
        }
      }
      return null;
    },
    [stageClips, viewStart, viewEnd],
  );

  const hitTestAutomationPoint = useCallback(
    (clientX: number, clientY: number, rect: DOMRect) => {
      if (!showAutomation || !automationLane?.points.length || rect.width <= 0 || rect.height <= 0) {
        return null;
      }
      const span = Math.max(0.001, viewEnd - viewStart);
      const trim = automationLane.trimOffset || 0;
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      for (const pt of automationLane.points) {
        const px = ((pt.time - viewStart) / span) * rect.width;
        const eff = Math.max(0, Math.min(1, pt.value + trim));
        const py = rect.height - 10 - eff * (rect.height - 20);
        if (Math.hypot(localX - px, localY - py) <= 11) {
          return pt;
        }
      }
      return null;
    },
    [showAutomation, automationLane, viewStart, viewEnd],
  );

  const hitTestBezierHandle = useCallback(
    (clientX: number, clientY: number, rect: DOMRect) => {
      if (!showAutomation || !automationLane || rect.width <= 0 || rect.height <= 0) return null;
      const handles = computeBezierMidpointHandles(
        automationLane,
        rect.width,
        rect.height,
        viewStart,
        viewEnd,
      );
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      for (const h of handles) {
        if (Math.hypot(localX - h.x, localY - h.y) <= 11) {
          return h;
        }
      }
      return null;
    },
    [showAutomation, automationLane, viewStart, viewEnd],
  );

  const hitTestWarpPin = useCallback(
    (clientX: number, rect: DOMRect) => {
      if (rect.width <= 0) return null;
      const span = Math.max(0.001, viewEnd - viewStart);
      const localX = clientX - rect.left;
      for (const c of stageClips) {
        for (const m of c.warpMarkers ?? []) {
          const mx = ((m.timelineSec - viewStart) / span) * rect.width;
          if (Math.abs(localX - mx) <= 10) {
            return { clip: c, marker: m };
          }
        }
      }
      return null;
    },
    [stageClips, viewStart, viewEnd],
  );

  const sampleClipEnvelopeAt = useCallback(
    (targetClip: DAWClip, clipRatio: number, heightPx: number) => {
      const cDur = Math.max(0.01, targetClip.duration || 0.01);
      const key = clipCacheKey(trackId, targetClip, stereoSplit, effectiveRev);
      const pyr = pyramidsByKey[key] ?? getWavePyramid(key) ?? null;
      const midY = heightPx * 0.5;
      const ampH = Math.max(4, heightPx * 0.45);
      if (!pyr) {
        return {
          peakMag: 0,
          snappedRatio: clipRatio,
          topY: midY,
          bottomY: midY,
          upperPeakY: midY - ampH * 0.25,
          lowerPeakY: midY + ampH * 0.25,
        };
      }
      const pyrDur = pyr.duration > 0 ? pyr.duration : cDur;
      const { startFrac: sFrac, endFrac: eFrac } = computeClipWindowFracs(targetClip, pyrDur);
      const rawLod = selectWaveLod(pyr, 512, eFrac - sFrac);
      const effSculpt = resolveClipEffectiveSculpt(targetClip);
      const lod =
        effSculpt && !isIdentityWaveSculpt(effSculpt)
          ? sculptWaveLod(rawLod, effSculpt, [sFrac, eFrac])
          : rawLod;
      const binStart = Math.max(0, Math.floor(sFrac * lod.bins));
      const binEnd = Math.max(binStart + 1, Math.min(lod.bins, Math.ceil(eFrac * lod.bins)));
      const spanBins = Math.max(1, binEnd - binStart);
      const centerIdx = Math.max(
        binStart,
        Math.min(binEnd - 1, binStart + Math.floor(clipRatio * spanBins)),
      );
      let bestIdx = centerIdx;
      let bestMag = -1;
      for (let i = Math.max(binStart, centerIdx - 2); i <= Math.min(binEnd - 1, centerIdx + 2); i++) {
        const mag = Math.max(Math.abs(lod.maxsL[i] || 0), Math.abs(lod.minsL[i] || 0));
        if (mag > bestMag) {
          bestMag = mag;
          bestIdx = i;
        }
      }
      const maxVal = Math.max(
        Math.abs(lod.maxsL[bestIdx] || 0),
        lod.maxsR ? Math.abs(lod.maxsR[bestIdx] || 0) : 0,
      );
      const minVal = Math.max(
        Math.abs(lod.minsL[bestIdx] || 0),
        lod.minsR ? Math.abs(lod.minsR[bestIdx] || 0) : 0,
      );
      const peakMag = Math.max(maxVal, minVal);
      const snappedRatio = Math.max(0.002, Math.min(0.998, (bestIdx - binStart + 0.5) / spanBins));
      const upperPeakY = Math.max(4, midY - maxVal * ampH);
      const lowerPeakY = Math.min(heightPx - 4, midY + minVal * ampH);
      return {
        peakMag,
        snappedRatio,
        topY: upperPeakY,
        bottomY: lowerPeakY,
        upperPeakY,
        lowerPeakY,
      };
    },
    [trackId, stereoSplit, effectiveRev, pyramidsByKey, resolveClipEffectiveSculpt],
  );

  const buildSculptDrag = useCallback(
    (
      pointerId: number,
      targetClip: DAWClip,
      clipRatio: number,
      localY: number,
      startX: number,
      startY: number,
      rect: DOMRect,
      shiftKey: boolean,
      requireExisting = false,
      isTouch = false,
      forcedPosition?: number,
    ):
      | {
          kind: 'sculptNode';
          pointerId: number;
          clip: DAWClip;
          nodeId: string;
          startX: number;
          startY: number;
          initialGainDb: number;
          initialWarpOffset: number;
          rect: DOMRect;
          moved: boolean;
          historyPushed: boolean;
        }
      | {
          kind: 'sculptAnchor';
          pointerId: number;
          clip: DAWClip;
          anchorId: string;
          anchorsSnapshot: GranularPeakAnchor[];
          pendingAnchor?: GranularPeakAnchor;
          isNewAnchor: boolean;
          grabSide: number;
          startX: number;
          startY: number;
          initialGainDb: number;
          initialTimeShift: number;
          initialBend: number;
          initialSmash: number;
          initialSmooth: number;
          initialSharpen: number;
          rect: DOMRect;
          moved: boolean;
          historyPushed: boolean;
        }
      | null => {
      const ownSculpt = resolveClipOwnSculpt(targetClip);
      const spanSec = Math.max(0.001, viewEnd - viewStart);
      const clipPxW = Math.max(1, ((targetClip.duration || 0.01) / spanSec) * rect.width);

      if (sculptMode === 'curve') {
        const nodes = ownSculpt.nodes?.length ? ownSculpt.nodes : DEFAULT_WAVE_SCULPT.nodes;
        const resolved = resolveCurveNodePositions(nodes);
        const nodeHitPx = isTouch ? 18 : 12;
        let nearest = resolved[0]?.node;
        let bestDist = Infinity;
        for (const { node, x: effPos } of resolved) {
          const dxPx = Math.abs((effPos - clipRatio) * clipPxW);
          if (requireExisting) {
            const ny = resolveCurveNodeCanvasY(node.gainDb, rect.height);
            const dyPx = Math.abs(localY - ny);
            if (dxPx > nodeHitPx || dyPx > nodeHitPx) continue;
            const d2 = Math.hypot(dxPx, dyPx);
            if (d2 < bestDist) {
              bestDist = d2;
              nearest = node;
            }
          } else if (dxPx < bestDist) {
            bestDist = dxPx;
            nearest = node;
          }
        }
        if (!nearest || (requireExisting && (isIdentityWaveSculpt(ownSculpt) || !Number.isFinite(bestDist)))) {
          return null;
        }
        return {
          kind: 'sculptNode',
          pointerId,
          clip: targetClip,
          nodeId: nearest.id,
          startX,
          startY,
          initialGainDb: nearest.gainDb,
          initialWarpOffset: nearest.warpOffset,
          rect,
          moved: false,
          historyPushed: false,
        };
      }

      const anchors = [...(ownSculpt.anchors ?? [])];
      let hitAnchor: GranularPeakAnchor | null = null;
      if (requireExisting) {
        // Strict 2D hit-test around rendered existing anchor circles so space above/below stays free for region selection
        const hitPx = isTouch ? 18 : 12;
        let bestDist = Infinity;
        for (const a of anchors) {
          const dxPx = Math.abs((a.position - clipRatio) * clipPxW);
          const ay = resolveAnchorCanvasY(a, rect.height);
          const dyPx = Math.abs(localY - ay);
          if (dxPx <= hitPx && dyPx <= hitPx) {
            const d2 = Math.hypot(dxPx, dyPx);
            if (d2 < bestDist) {
              bestDist = d2;
              hitAnchor = a;
            }
          }
        }
        if (!hitAnchor) return null;
      } else {
        const hitTolRatio = Math.max(0.009, (isTouch ? 20 : 14) / clipPxW);
        let bestDist = hitTolRatio;
        for (const a of anchors) {
          const d = Math.abs(a.position - clipRatio);
          if (d <= bestDist) {
            bestDist = d;
            hitAnchor = a;
          }
        }
      }

      const grabSide = localY < rect.height * 0.5 ? 1 : -1;
      if (hitAnchor) {
        return {
          kind: 'sculptAnchor',
          pointerId,
          clip: targetClip,
          anchorId: hitAnchor.id,
          anchorsSnapshot: anchors,
          isNewAnchor: false,
          grabSide,
          startX,
          startY,
          initialGainDb: hitAnchor.gainDb ?? 0,
          initialTimeShift: hitAnchor.timeShift ?? 0,
          initialBend: hitAnchor.bend ?? 0,
          initialSmash: hitAnchor.smash ?? 0,
          initialSmooth: hitAnchor.smooth ?? 0,
          initialSharpen: hitAnchor.sharpen ?? 0,
          rect,
          moved: false,
          historyPushed: false,
        };
      }

      const env = sampleClipEnvelopeAt(targetClip, clipRatio, rect.height);
      const polarity: 'both' | 'upper' | 'lower' =
        trackId === 'master' || shiftKey ? 'both' : localY < rect.height * 0.5 ? 'upper' : 'lower';
      const defaultRadius = Math.max(
        GESTURE_CONFIG.newAnchorMinRadius,
        Math.min(GESTURE_CONFIG.newAnchorMaxRadius, 14 / Math.max(80, clipPxW)),
      );
      const pendingAnchor: GranularPeakAnchor = {
        id: `pk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        position: forcedPosition !== undefined ? forcedPosition : env.snappedRatio,
        radius: defaultRadius,
        gainDb: 0,
        timeShift: 0,
        bend: 0,
        smash: 0,
        smooth: 0,
        sharpen: 0,
        polarity,
      };
      return {
        kind: 'sculptAnchor',
        pointerId,
        clip: targetClip,
        anchorId: pendingAnchor.id,
        anchorsSnapshot: anchors,
        pendingAnchor,
        isNewAnchor: true,
        grabSide,
        startX,
        startY,
        initialGainDb: 0,
        initialTimeShift: 0,
        initialBend: 0,
        initialSmash: 0,
        initialSmooth: 0,
        initialSharpen: 0,
        rect,
        moved: false,
        historyPushed: false,
      };
    },
    [resolveClipOwnSculpt, viewStart, viewEnd, sculptMode, sampleClipEnvelopeAt, trackId],
  );

  const selectTrack = useCallback(() => {
    useDawStore.getState().setSelectedTrackId(trackId);
    onSelectTrack?.();
  }, [trackId, onSelectTrack]);

  const safeSetCapture = (el: Element | null | undefined, pointerId: number) => {
    if (!el || !el.isConnected || typeof el.setPointerCapture !== 'function') return;
    try {
      el.setPointerCapture(pointerId);
    } catch (err) {
      console.warn('[clip] setPointerCapture skipped', err);
    }
  };

  const safeReleaseCapture = (el: Element | null | undefined, pointerId: number) => {
    if (!el || !el.isConnected || typeof el.hasPointerCapture !== 'function') return;
    try {
      if (el.hasPointerCapture(pointerId)) {
        el.releasePointerCapture(pointerId);
      }
    } catch (err) {
      console.warn('[clip] releasePointerCapture skipped', err);
    }
  };

  useEffect(() => {
    if (!isClipLocked) return;
    setFxPopoverClipId(null);
    setHoverSculptPeak(null);
    setSplitGuideSec(null);
    setActiveFadeDrag(null);
    setSlipPreview(null);
  }, [isClipLocked]);

  const applyClipFadeLive = useCallback(
    (
      targetClip: DAWClip,
      patch: {
        fadeIn?: number;
        fadeOut?: number;
        fadeCurve?: FadeCurve;
        fadeInShape?: number;
        fadeInBend?: number;
        fadeOutShape?: number;
        fadeOutBend?: number;
      },
    ) => {
      if (isClipLocked) return;
      const clamped = clampClipFades(
        targetClip.duration,
        patch.fadeIn ?? targetClip.fadeIn ?? 0,
        patch.fadeOut ?? targetClip.fadeOut ?? 0,
      );
      const nextCurve = patch.fadeCurve ?? targetClip.fadeCurve ?? 'equalPower';
      const clampShape = (v: number) => Math.max(-1, Math.min(1, Number(v.toFixed(3))));
      const clampBend = (v: number) => Math.max(0, Math.min(1, Number(v.toFixed(3))));
      const shapes = {
        fadeInShape: clampShape(patch.fadeInShape ?? targetClip.fadeInShape ?? 0),
        fadeInBend: clampBend(patch.fadeInBend ?? targetClip.fadeInBend ?? 0),
        fadeOutShape: clampShape(patch.fadeOutShape ?? targetClip.fadeOutShape ?? 0),
        fadeOutBend: clampBend(patch.fadeOutBend ?? targetClip.fadeOutBend ?? 0),
      };
      updateClipFades(trackId, targetClip.id, {
        fadeIn: clamped.fadeIn,
        fadeOut: clamped.fadeOut,
        fadeCurve: nextCurve,
        ...shapes,
      });
      dspHost.setClipFades(trackId, targetClip.id, clamped.fadeIn, clamped.fadeOut, nextCurve, shapes);
    },
    [isClipLocked, trackId, updateClipFades],
  );

  const applyClipGainLive = useCallback(
    (targetClip: DAWClip, nextGainDb: number) => {
      if (isClipLocked) return;
      const clampedDb = Math.max(-24, Math.min(12, Number(nextGainDb.toFixed(1))));
      updateClipGainPan(trackId, targetClip.id, { gainDb: clampedDb });
      dspHost.setClipGainPan(trackId, targetClip.id, clampedDb, targetClip.pan ?? 0);
    },
    [isClipLocked, trackId, updateClipGainPan],
  );

  const toggleClipFx = useCallback(
    (targetClip: DAWClip, kind: DeviceKind) => {
      if (isClipLocked) return;
      const existing = targetClip.devices ?? [];
      const foundIdx = existing.findIndex((d) => d.kind === kind);
      if (foundIdx >= 0) {
        for (let i = 0; i < existing.length; i++) {
          dawEngine.removePlacementFx(trackId, targetClip.id, i + 1);
        }
        const remaining = existing.filter((_, idx) => idx !== foundIdx);
        remaining.forEach((dev, idx) => {
          const slotId = idx + 1;
          dawEngine.addPlacementFx(trackId, targetClip.id, slotId, dev.kind);
          const encoded = encodeDeviceParams(dev.kind, dev.params ?? {});
          for (const [pidStr, val] of Object.entries(encoded)) {
            dawEngine.setPlacementFxParam(trackId, targetClip.id, slotId, Number(pidStr), val);
          }
        });
        updateClip(trackId, targetClip.id, { devices: remaining });
        toast.message(`Removed clip ${existing[foundIdx].name}`);
      } else {
        const created = createDefaultDevice(kind);
        const nextDevices = [...existing, created];
        const slotId = nextDevices.length;
        dawEngine.addPlacementFx(trackId, targetClip.id, slotId, kind);
        const encoded = encodeDeviceParams(kind, created.params ?? {});
        for (const [pidStr, val] of Object.entries(encoded)) {
          dawEngine.setPlacementFxParam(trackId, targetClip.id, slotId, Number(pidStr), val);
        }
        updateClip(trackId, targetClip.id, { devices: nextDevices });
        toast.success(`Added clip ${created.name}`);
      }
    },
    [isClipLocked, trackId, updateClip],
  );

  const updateClipFxParams = useCallback(
    (
      targetClip: DAWClip,
      kind: DeviceKind,
      paramPatch: Record<string, number | string | boolean>,
    ) => {
      if (isClipLocked) return;
      const existing = targetClip.devices ?? [];
      const foundIdx = existing.findIndex((d) => d.kind === kind);
      let nextDevices: typeof existing;
      let slotId: number;
      let mergedParams: Record<string, number | string | boolean>;
      if (foundIdx >= 0) {
        slotId = foundIdx + 1;
        mergedParams = { ...(existing[foundIdx].params ?? {}), ...paramPatch };
        nextDevices = existing.map((dev, idx) =>
          idx === foundIdx ? { ...dev, enabled: true, bypassed: false, params: mergedParams } : dev,
        );
      } else {
        const created = createDefaultDevice(kind);
        mergedParams = { ...(created.params ?? {}), ...paramPatch };
        nextDevices = [...existing, { ...created, enabled: true, bypassed: false, params: mergedParams }];
        slotId = nextDevices.length;
        dawEngine.addPlacementFx(trackId, targetClip.id, slotId, kind);
      }
      const encoded = encodeDeviceParams(kind, mergedParams);
      for (const [pidStr, val] of Object.entries(encoded)) {
        dawEngine.setPlacementFxParam(trackId, targetClip.id, slotId, Number(pidStr), val);
      }
      updateClip(trackId, targetClip.id, { devices: nextDevices });
    },
    [isClipLocked, trackId, updateClip],
  );

  const handleAutoWarpClip = useCallback(
    async (targetClip: DAWClip) => {
      if (isClipLocked) return;
      try {
        const buf =
          targetClip.buffer ??
          dawEngine.getClipAudioBuffer(trackId, targetClip.id) ??
          (targetClip.url ? await getDecodedAudioBuffer(targetClip.url, 'high') : undefined);
        if (!buf || buf.length === 0) {
          toast.info('Clip audio is still loading');
          return;
        }
        const detected = await detectTempoAndBeats(buf);
        const targetBpm = bpm || 120;
        const { markers, warpedDurationSec } = buildAutoWarpMarkers(
          targetClip,
          buf.duration,
          detected.bpm,
          targetBpm,
          detected.beatsSec,
        );
        const nextMode = targetClip.warpMode ?? 'elastic';
        setClipWarpMarkers(trackId, targetClip.id, markers);
        updateClip(trackId, targetClip.id, {
          duration: warpedDurationSec,
          warpMode: nextMode,
        });
        dspHost.setClipWarpMarkers(trackId, targetClip.id, markers, nextMode);
        toast.success(`Auto-warped ${Math.round(detected.bpm)} -> ${Math.round(targetBpm)} BPM`);
      } catch (err) {
        console.warn('[clip] auto-warp failed:', err);
        toast.error('Could not auto-warp clip');
      }
    },
    [bpm, isClipLocked, setClipWarpMarkers, trackId, updateClip],
  );

  const handleSliceTransients = useCallback(
    async (targetClip: DAWClip) => {
      if (isClipLocked) return;
      try {
        const buf =
          targetClip.buffer ??
          dawEngine.getClipAudioBuffer(trackId, targetClip.id) ??
          (targetClip.url ? await getDecodedAudioBuffer(targetClip.url, 'high') : undefined);
        if (!buf || buf.length === 0) {
          toast.info('Clip audio is still loading');
          return;
        }
        const slices = detectTransientSlices(buf);
        const markers = slices.slice(0, 64).map((tSec, idx) => ({
          id: `tr-${idx}-${Math.round(tSec * 1000)}`,
          sourceSec: Number(((targetClip.offset || 0) + tSec).toFixed(4)),
          timelineSec: Number(((targetClip.startTime || 0) + tSec).toFixed(4)),
        }));
        const nextMode = targetClip.warpMode ?? 'transient';
        setClipWarpMarkers(trackId, targetClip.id, markers);
        setClipWarpMode(trackId, targetClip.id, nextMode);
        dspHost.setClipWarpMarkers(trackId, targetClip.id, markers, nextMode);
        toast.success(`Marked ${markers.length} transient warp anchors`);
      } catch (err) {
        console.warn('[clip] transient slicing failed:', err);
        toast.error('Could not slice clip transients');
      }
    },
    [isClipLocked, setClipWarpMarkers, setClipWarpMode, trackId],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!interactive || e.button !== 0 || dragRef.current) return;
    const pointerId = e.pointerId ?? 0;
    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    if (isClipLocked) {
      e.stopPropagation();
      selectTrack();
      if (
        spectralMode !== 'wave' ||
        stageTool === 'split' ||
        stageTool === 'warp' ||
        stageTool === 'slip' ||
        stageTool === 'sculpt'
      ) {
        toast.info('Unfreeze track to edit clips');
      }
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    clearHoldTimer();
    clickSuppressCleanupRef.current?.();
    clickSuppressCleanupRef.current = null;
    pointerHandledClickRef.current = false;

    selectTrack();

    // 1. Interactive Automation Curve & Bezier Midpoint Tension Mode
    if (showAutomation) {
      const laneParam = automationLane?.param || 'volume';
      const hitPt = hitTestAutomationPoint(e.clientX, e.clientY, rect);
      if (hitPt) {
        dragRef.current = { kind: 'auto', pointerId, pointId: hitPt.id, param: laneParam, rect };
        safeSetCapture(canvas, pointerId);
        attachWindowDrag();
        return;
      }
      const hitMid = hitTestBezierHandle(e.clientX, e.clientY, rect);
      if (hitMid) {
        setActiveCurvePointId(hitMid.pointId);
        dragRef.current = {
          kind: 'autoCurve',
          pointerId,
          pointId: hitMid.pointId,
          param: laneParam,
          startY: e.clientY,
          startCurve: hitMid.curve,
          rect,
        };
        safeSetCapture(canvas, pointerId);
        attachWindowDrag();
        return;
      }
      const sec = clientToSec(e.clientX, rect, false);
      const yRatio = Math.max(0, Math.min(1, (e.clientY - rect.top - 10) / Math.max(1, rect.height - 20)));
      const val = Number(Math.max(0, Math.min(1, 1 - yRatio)).toFixed(3));
      const pointId = `pt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      setAutomationPoint(trackId, laneParam, {
        id: pointId,
        time: Number(sec.toFixed(3)),
        value: val,
      });
      dragRef.current = { kind: 'auto', pointerId, pointId, param: laneParam, rect };
      safeSetCapture(canvas, pointerId);
      attachWindowDrag();
      return;
    }

    // 2. Interactive 5-Tool Spectral Editor (BOX, BRUSH, LASSO, COMB, HEAL)
    if (spectralMode !== 'wave') {
      const originSec = clientToSec(e.clientX, rect, false);
      const originHz = yRatioToHz((e.clientY - rect.top) / rect.height);
      const targetClip = findClipAtTime(stageClips, originSec) ?? stageClips[0];
      const clipId = targetClip?.id ?? `clip-${trackId}`;

      if (spectralTool === 'brush') {
        const spanSec = Math.max(0.05, viewEnd - viewStart);
        const radiusSec = Math.max(0.04, (spectralBrushSize / Math.max(1, rect.width)) * spanSec * 0.75);
        const radiusHz = Math.max(40, originHz * (spectralBrushSize / 120));
        brushStrokesRef.current = [{ timeSec: originSec, freqHz: originHz, radiusSec, radiusHz }];
        setDraft({
          trackId,
          clipId,
          tool: 'brush',
          brushStrokes: [...brushStrokesRef.current],
        });
      } else if (spectralTool === 'lasso') {
        lassoPointsRef.current = [{ timeSec: originSec, freqHz: originHz }];
        setDraft({
          trackId,
          clipId,
          tool: 'lasso',
          lassoPoints: [...lassoPointsRef.current],
        });
      }

      dragRef.current = {
        kind: 'spectral',
        pointerId,
        clipId,
        originSec,
        originHz,
        rect,
        moved: false,
      };
      safeSetCapture(canvas, pointerId);
      attachWindowDrag();
      return;
    }

    // 3. Razor Split Tool
    if (stageTool === 'split') {
      const clickSec = clientToSec(e.clientX, rect, snapToGrid);
      const hitClip = findClipAtTime(stageClips, clickSec);
      if (hitClip) {
        const res = splitClipAt(trackId, hitClip.id, clickSec);
        if (res) {
          const lockedIds = getPhaseLockedGroupIds();
          let groupSplits = 0;
          if (lockedIds.includes(trackId)) {
            for (const peerId of lockedIds) {
              if (peerId === trackId) continue;
              if (splitClipAt(peerId, null, clickSec)) {
                groupSplits += 1;
              }
            }
          }
          suppressTrailingClick();
          toast.success(
            groupSplits > 0
              ? `Phase-locked split (${groupSplits + 1} tracks) at ${formatTimecode(clickSec, true)}`
              : `Split ${hitClip.name} at ${formatTimecode(clickSec, true)}`,
          );
        } else {
          toast.info('Click inside the clip away from its edges to split');
        }
      }
      return;
    }

    // 4. Warp Pin Dragging
    if (stageTool === 'warp') {
      const hitPin = hitTestWarpPin(e.clientX, rect);
      if (hitPin) {
        setActiveWarpMarkerId(hitPin.marker.id);
        dragRef.current = {
          kind: 'warpPin',
          pointerId,
          clip: hitPin.clip,
          markerId: hitPin.marker.id,
          sourceSec: hitPin.marker.sourceSec,
          rect,
          historyPushed: false,
        };
        safeSetCapture(canvas, pointerId);
        attachWindowDrag();
        return;
      }
    }

    // 5. Slip Tool or Alt+Drag Slip Clip Content (Alt+Drag in Sculpt mode is Smash!)
    if (stageTool === 'slip' || (stageTool !== 'sculpt' && e.altKey)) {
      const clickSec = clientToSec(e.clientX, rect, false);
      const hitClip = findClipAtTime(stageClips, clickSec);
      if (hitClip) {
        dragRef.current = {
          kind: 'slip',
          pointerId,
          clip: hitClip,
          startX: e.clientX,
          rect,
          deltaSec: 0,
        };
        safeSetCapture(canvas, pointerId);
        attachWindowDrag();
        return;
      }
    }

    // 6. Multi-Point Pre-FX Clip Gain Envelope Node Drag / Shift+Click Add
    if (stageTool === 'select') {
      const hitEnv = hitTestClipGainNode(e.clientX, e.clientY, rect);
      if (hitEnv) {
        setActiveGainEnv({ clipId: hitEnv.clip.id, index: hitEnv.index });
        dragRef.current = {
          kind: 'gainEnv',
          pointerId,
          clipId: hitEnv.clip.id,
          clipStart: hitEnv.clip.startTime || 0,
          clipDuration: Math.max(0.05, hitEnv.clip.duration || 0.05),
          pointIndex: hitEnv.index,
          rect,
        };
        safeSetCapture(canvas, pointerId);
        attachWindowDrag();
        return;
      }
      if (e.shiftKey) {
        const clickSec = clientToSec(e.clientX, rect, false);
        const hitClip = findClipAtTime(stageClips, clickSec);
        if (hitClip) {
          const clipDur = Math.max(0.05, hitClip.duration || 0.05);
          const relSec = Number(Math.max(0, Math.min(clipDur, clickSec - (hitClip.startTime || 0))).toFixed(3));
          const gainDb = yToClipGainDb(e.clientY - rect.top, rect.height);
          const baseDb = Number.isFinite(hitClip.gainDb) ? Number(hitClip.gainDb) : 0;
          const prevPts =
            hitClip.gainEnvelope && hitClip.gainEnvelope.length > 0
              ? [...hitClip.gainEnvelope]
              : [
                  { relSec: 0, gainDb: baseDb },
                  { relSec: Number(clipDur.toFixed(3)), gainDb: baseDb },
                ];
          const nextPts = [...prevPts, { relSec, gainDb }].sort((a, b) => a.relSec - b.relSec);
          const insertedIdx = nextPts.findIndex((p) => p.relSec === relSec && p.gainDb === gainDb);
          commitClipGainEnvelope(hitClip.id, nextPts);
          const targetIdx = insertedIdx >= 0 ? insertedIdx : nextPts.length - 1;
          setActiveGainEnv({ clipId: hitClip.id, index: targetIdx });
          dragRef.current = {
            kind: 'gainEnv',
            pointerId,
            clipId: hitClip.id,
            clipStart: hitClip.startTime || 0,
            clipDuration: clipDur,
            pointIndex: targetIdx,
            rect,
          };
          safeSetCapture(canvas, pointerId);
          attachWindowDrag();
          return;
        }
      }
    }

    // 6b. Dedicated Instant Wave-Sculpt Mode (`stageTool === 'sculpt'`)
    if (stageTool === 'sculpt') {
      const clickSec = clientToSec(e.clientX, rect, false);
      const hitClip = findClipAtTime(stageClips, clickSec) ?? stageClips[0];
      if (hitClip) {
        const cDur = Math.max(0.01, hitClip.duration || 0.01);
        const clipRatio = Math.max(0, Math.min(1, (clickSec - (hitClip.startTime || 0)) / cDur));
        const localY = e.clientY - rect.top;
        const sculptDrag = buildSculptDrag(
          pointerId,
          hitClip,
          clipRatio,
          localY,
          e.clientX,
          e.clientY,
          rect,
          e.shiftKey,
          false,
        );
        if (sculptDrag) {
          dragRef.current = sculptDrag;
          if (sculptDrag.kind === 'sculptNode') setActiveSculptNodeId(sculptDrag.nodeId);
          else setActiveSculptAnchorId(sculptDrag.anchorId);
          safeSetCapture(canvas, pointerId);
          attachWindowDrag();
          return;
        }
      }
    }

    // 7. Smart Instant Wave-Sculpt + Click+Hold / Drag-to-Select Region & Quick Click-to-Seek
    const rawOriginSec = clientToSec(e.clientX, rect, false);
    const originSec = snapToGrid ? clientToSec(e.clientX, rect, true) : rawOriginSec;
    const isTouchPointer = e.pointerType === 'touch' || isCoarse;

    if (stageTool === 'select') {
      const hitClip = findClipAtTime(stageClips, rawOriginSec);
      if (hitClip) {
        const cStart = hitClip.startTime || 0;
        const cDur = Math.max(0.01, hitClip.duration || 0.01);
        const clipRatio = Math.max(0, Math.min(1, (rawOriginSec - cStart) / cDur));
        const localY = e.clientY - rect.top;

        // 7a. Existing placed sculpt anchor or macro node hit (strict 2D) -> immediate direct sculpt/warp drag
        const existingHit = buildSculptDrag(
          pointerId,
          hitClip,
          clipRatio,
          localY,
          e.clientX,
          e.clientY,
          rect,
          e.shiftKey,
          true,
          isTouchPointer,
        );
        if (existingHit) {
          dragRef.current = existingHit;
          if (existingHit.kind === 'sculptNode') setActiveSculptNodeId(existingHit.nodeId);
          else setActiveSculptAnchorId(existingHit.anchorId);
          safeSetCapture(canvas, pointerId);
          attachWindowDrag();
          return;
        }

        // 7b. Smart-Touch inside waveform body (matches wave/gestures.ts):
        //   - Immediate horizontal drag before 150ms (|dx| >= |dy| * 0.85) -> creates area-selector
        //   - Hold (>= 150ms) on EITHER Desktop or Mobile -> locks into wave-sculpt (drag ANY direction to warp/sculpt)
        //   - Immediate vertical pull before 150ms (|dy| > |dx| / 0.85) -> instantly sculpts peak
        const env = sampleClipEnvelopeAt(hitClip, clipRatio, rect.height);
        const pad = isTouchPointer ? 14 : 9;
        const inWaveBody =
          env.peakMag > 0.02 && localY >= env.topY - pad && localY <= env.bottomY + pad;
        if (inWaveBody) {
          dragRef.current = {
            kind: 'selectOrSculpt',
            pointerId,
            clip: hitClip,
            clipRatio,
            localY,
            originSec,
            rawOriginSec,
            startX: e.clientX,
            startY: e.clientY,
            isTouch: isTouchPointer,
            shiftKey: e.shiftKey,
            rect,
            moved: false,
            held: false,
          };
          safeSetCapture(canvas, pointerId);
          attachWindowDrag();
          holdTimerRef.current = setTimeout(() => {
            const cur = dragRef.current;
            if (!cur || cur.kind !== 'selectOrSculpt' || cur.pointerId !== pointerId || cur.moved) {
              return;
            }
            const promoted = buildSculptDrag(
              pointerId,
              cur.clip,
              cur.clipRatio,
              cur.localY,
              cur.startX,
              cur.startY,
              cur.rect,
              cur.shiftKey,
              false,
              cur.isTouch,
            );
            if (promoted) {
              dragRef.current = promoted;
              if (promoted.kind === 'sculptNode') {
                setActiveSculptNodeId(promoted.nodeId);
              } else {
                setActiveSculptAnchorId(promoted.anchorId);
                const holdEnv = sampleClipEnvelopeAt(cur.clip, cur.clipRatio, cur.rect.height);
                const holdPeakY =
                  cur.localY < cur.rect.height * 0.5 ? holdEnv.upperPeakY : holdEnv.lowerPeakY;
                setHeldSculptAnchor({
                  clipId: cur.clip.id,
                  ratio: promoted.pendingAnchor?.position ?? holdEnv.snappedRatio,
                  peakY: holdPeakY,
                });
              }
            }
          }, GESTURE_CONFIG.holdDelayMs);
          return;
        }
      }
    }

    dragRef.current = {
      kind: 'select',
      pointerId,
      originSec,
      rawOriginSec,
      startX: e.clientX,
      rect,
      moved: false,
      held: false,
    };
    safeSetCapture(canvas, pointerId);
    attachWindowDrag();
    holdTimerRef.current = setTimeout(() => {
      const cur = dragRef.current;
      if (!cur || cur.kind !== 'select' || cur.pointerId !== pointerId || cur.moved) return;
      cur.held = true;
      const rawBarSec = secondsPerBar(bpm, timeSignature);
      const barSec = Number.isFinite(rawBarSec) && rawBarSec > 0 ? Math.max(0.5, rawBarSec) : 2;
      const anchor = snapToGrid ? cur.originSec : cur.rawOriginSec;
      const start = Math.max(0, Math.min(Math.max(0, safeDur - 0.5), anchor));
      const end = Math.min(safeDur, start + Math.min(barSec, Math.max(0.5, safeDur - start)));
      if (end - start >= 0.1) {
        onClearActiveExtracted?.();
        setSelection({
          start: Number(start.toFixed(2)),
          end: Number(end.toFixed(2)),
        });
      }
    }, HOLD_SELECT_MS);
  };

  const processDragMove = (
    e: {
      clientX: number;
      clientY: number;
      pointerId?: number;
      pointerType?: string;
      altKey?: boolean;
      shiftKey?: boolean;
    },
    nativeEvent?: Event,
  ) => {
    let active = dragRef.current;
    if (!active || (e.pointerId ?? 0) !== active.pointerId) return;
    if (nativeEvent) {
      if (handledPointerEventsRef.current.has(nativeEvent)) return;
      handledPointerEventsRef.current.add(nativeEvent);
    }

    if (active.kind === 'selectOrSculpt') {
      const dx = e.clientX - active.startX;
      const dy = e.clientY - active.startY;
      const adx = Math.abs(dx);
      const ady = Math.abs(dy);
      const thresh = active.isTouch ? GESTURE_CONFIG.touchMoveThresholdPx : GESTURE_CONFIG.tapMaxMovePx;
      if (Math.hypot(dx, dy) < thresh) return;
      clearHoldTimer();
      const wantsAreaSelect = adx >= ady * 0.85;
      if (!wantsAreaSelect) {
        const promoted = buildSculptDrag(
          active.pointerId,
          active.clip,
          active.clipRatio,
          active.localY,
          active.startX,
          active.startY,
          active.rect,
          active.shiftKey || Boolean(e.shiftKey),
          false,
          active.isTouch,
        );
        if (promoted) {
          dragRef.current = promoted;
          active = promoted;
          if (promoted.kind === 'sculptNode') setActiveSculptNodeId(promoted.nodeId);
          else setActiveSculptAnchorId(promoted.anchorId);
        }
      } else {
        setHeldSculptAnchor(null);
        const selectDrag = {
          kind: 'select' as const,
          pointerId: active.pointerId,
          originSec: active.originSec,
          rawOriginSec: active.rawOriginSec,
          startX: active.startX,
          rect: active.rect,
          moved: true,
          held: false,
        };
        dragRef.current = selectDrag;
        active = selectDrag;
      }
    }

    if (active.kind === 'sculptNode') {
      const dx = e.clientX - active.startX;
      const dy = e.clientY - active.startY;
      if (!active.moved && Math.hypot(dx, dy) >= 3) {
        active.moved = true;
      }
      if (!active.moved) return;
      if (!active.historyPushed) {
        active.historyPushed = true;
        beginHistoryGesture();
        pushHistory();
      }
      const spanSec = Math.max(0.001, viewEnd - viewStart);
      const clipPxW = Math.max(40, ((active.clip.duration || 0.01) / spanSec) * active.rect.width);
      const normDy = -dy / Math.max(18, active.rect.height * 0.36);
      const normDx = dx / clipPxW;
      const nextGainDb = Math.max(
        GESTURE_CONFIG.gainMinDb,
        Math.min(
          GESTURE_CONFIG.curveGainMaxDb,
          Number((active.initialGainDb + normDy * 14).toFixed(1)),
        ),
      );
      const nextWarp = Math.max(
        -GESTURE_CONFIG.warpBound,
        Math.min(
          GESTURE_CONFIG.warpBound,
          Number((active.initialWarpOffset + normDx / CURVE_WARP_FACTOR).toFixed(3)),
        ),
      );
      const baseSculpt = resolveClipOwnSculpt(active.clip);
      const baseNodes = baseSculpt.nodes?.length ? baseSculpt.nodes : DEFAULT_WAVE_SCULPT.nodes;
      const nextNodes = baseNodes.map((n) =>
        n.id === active.nodeId ? { ...n, gainDb: nextGainDb, warpOffset: nextWarp } : n,
      );
      commitClipOrTrackSculpt(active.clip, { mode: 'curve', nodes: nextNodes });
      return;
    }

    if (active.kind === 'sculptAnchor') {
      const dx = e.clientX - active.startX;
      const dy = e.clientY - active.startY;
      if (!active.moved) {
        if (Math.hypot(dx, dy) < 3) return;
        active.moved = true;
        setHeldSculptAnchor(null);
        if (active.isNewAnchor && active.pendingAnchor) {
          let snap = [...active.anchorsSnapshot];
          if (snap.length >= GESTURE_CONFIG.maxAnchors) {
            snap = snap.slice(snap.length - (GESTURE_CONFIG.maxAnchors - 1));
          }
          snap.push(active.pendingAnchor);
          active.anchorsSnapshot = snap;
          active.isNewAnchor = false;
        }
      }
      if (!active.historyPushed) {
        active.historyPushed = true;
        beginHistoryGesture();
        pushHistory();
      }
      const spanSec = Math.max(0.001, viewEnd - viewStart);
      const clipPxW = Math.max(40, ((active.clip.duration || 0.01) / spanSec) * active.rect.width);
      const normDy = -dy / Math.max(18, active.rect.height * 0.36);
      const polarityMode = trackId === 'master' ? 'both' : 'lobe';
      const nextAnchors = active.anchorsSnapshot.map((anchor) => {
        if (anchor.id !== active.anchorId) return anchor;
        const verticalSign =
          polarityMode === 'lobe' ? (anchor.polarity === 'lower' ? -1 : 1) : active.grabSide;
        const signedVertical = normDy * verticalSign;
        const anchorPxSpan = Math.max(
          22,
          (anchor.radius || GESTURE_CONFIG.defaultAnchorRadius) * clipPxW * 2.5,
        );
        const localNormDx = dx / anchorPxSpan;
        const nextGainDb = Math.max(
          GESTURE_CONFIG.gainMinDb,
          Math.min(
            GESTURE_CONFIG.gainMaxDb,
            Number((active.initialGainDb + signedVertical * 16).toFixed(1)),
          ),
        );
        const nextTimeShift = Math.max(
          -0.65,
          Math.min(0.65, Number((active.initialTimeShift + localNormDx * 0.48).toFixed(3))),
        );
        const nextBend = Math.max(
          -1,
          Math.min(
            1,
            Number((active.initialBend + localNormDx * GESTURE_CONFIG.bendFactor).toFixed(2)),
          ),
        );
        const nextSharpen =
          signedVertical > 0
            ? Math.max(0, Math.min(1, Number((active.initialSharpen + signedVertical * 0.65).toFixed(2))))
            : Math.max(0, Number((active.initialSharpen * Math.max(0, 1 + signedVertical * 0.6)).toFixed(2)));
        const nextSmooth =
          signedVertical < 0
            ? Math.max(0, Math.min(1, Number((active.initialSmooth + Math.abs(signedVertical) * 0.65).toFixed(2))))
            : Math.max(0, Number((active.initialSmooth * Math.max(0, 1 - signedVertical * 0.6)).toFixed(2)));
        const nextSmash = e.altKey
          ? Math.max(0, Math.min(1, Number((active.initialSmash + Math.abs(normDy) * 0.9).toFixed(2))))
          : active.initialSmash;
        return {
          ...anchor,
          gainDb: nextGainDb,
          timeShift: nextTimeShift,
          bend: nextBend,
          sharpen: nextSharpen,
          smooth: nextSmooth,
          smash: nextSmash,
        };
      });
      active.anchorsSnapshot = nextAnchors;
      commitClipOrTrackSculpt(active.clip, { mode: 'granular', anchors: nextAnchors });
      return;
    }

    if (active.kind === 'auto') {
      const sec = clientToSec(e.clientX, active.rect, false);
      const yRatio = Math.max(
        0,
        Math.min(1, (e.clientY - active.rect.top - 10) / Math.max(1, active.rect.height - 20)),
      );
      const val = Number(Math.max(0, Math.min(1, 1 - yRatio)).toFixed(3));
      setAutomationPoint(trackId, active.param, {
        id: active.pointId,
        time: Number(sec.toFixed(3)),
        value: val,
      });
      return;
    }

    if (active.kind === 'autoCurve') {
      const dy = active.startY - e.clientY;
      const scale = Math.max(24, active.rect.height * 0.35);
      const nextCurve = Math.max(-1, Math.min(1, Number((active.startCurve + dy / scale).toFixed(3))));
      setAutomationPointCurve(trackId, active.param, active.pointId, nextCurve);
      return;
    }

    if (active.kind === 'gainEnv') {
      const latestClip = useDawStore
        .getState()
        .tracks.find((t) => t.id === trackId)
        ?.clips.find((c) => c.id === active.clipId);
      const existing = latestClip?.gainEnvelope ? [...latestClip.gainEnvelope].sort((a, b) => a.relSec - b.relSec) : [];
      if (active.pointIndex < 0 || active.pointIndex >= existing.length) return;
      const timelineSec = clientToSec(e.clientX, active.rect, false);
      const relSec = Number(
        Math.max(0, Math.min(active.clipDuration, timelineSec - active.clipStart)).toFixed(3),
      );
      const gainDb = yToClipGainDb(e.clientY - active.rect.top, active.rect.height);
      const updated = existing.map((pt, idx) =>
        idx === active.pointIndex ? { ...pt, relSec, gainDb } : pt,
      );
      updated.sort((a, b) => a.relSec - b.relSec);
      const nextIdx = updated.findIndex((p) => p.relSec === relSec && p.gainDb === gainDb);
      if (nextIdx >= 0 && nextIdx !== active.pointIndex) {
        active.pointIndex = nextIdx;
        setActiveGainEnv({ clipId: active.clipId, index: nextIdx });
      }
      commitClipGainEnvelope(active.clipId, updated);
      return;
    }

    if (active.kind === 'spectral') {
      const curSec = clientToSec(e.clientX, active.rect, false);
      const curHz = yRatioToHz((e.clientY - active.rect.top) / active.rect.height);
      const startSec = Math.min(active.originSec, curSec);
      const endSec = Math.max(active.originSec, curSec);

      if (spectralTool === 'box' || spectralTool === 'heal') {
        const lowHz = Math.min(active.originHz, curHz);
        const highHz = Math.max(active.originHz, curHz);
        if (endSec - startSec >= 0.12 && highHz - lowHz >= 30) {
          active.moved = true;
          setDraft({
            trackId,
            clipId: active.clipId,
            tool: spectralTool,
            box: { startSec, endSec, lowHz, highHz },
          });
        }
      } else if (spectralTool === 'brush') {
        active.moved = true;
        const spanSec = Math.max(0.05, viewEnd - viewStart);
        const radiusSec = Math.max(0.04, (spectralBrushSize / Math.max(1, active.rect.width)) * spanSec * 0.75);
        const radiusHz = Math.max(40, curHz * (spectralBrushSize / 120));
        const prevStrokes = brushStrokesRef.current;
        const last = prevStrokes[prevStrokes.length - 1];
        if (!last || Math.abs(last.timeSec - curSec) > radiusSec * 0.35 || Math.abs(last.freqHz - curHz) > radiusHz * 0.35) {
          const nextStrokes = [...prevStrokes.slice(-180), { timeSec: curSec, freqHz: curHz, radiusSec, radiusHz }];
          brushStrokesRef.current = nextStrokes;
          setDraft({
            trackId,
            clipId: active.clipId,
            tool: 'brush',
            brushStrokes: nextStrokes,
          });
        }
      } else if (spectralTool === 'lasso') {
        active.moved = true;
        const prevPts = lassoPointsRef.current;
        const last = prevPts[prevPts.length - 1];
        if (!last || Math.abs(last.timeSec - curSec) > 0.03 || Math.abs(last.freqHz - curHz) > 25) {
          const nextPts = [...prevPts.slice(-160), { timeSec: curSec, freqHz: curHz }];
          lassoPointsRef.current = nextPts;
          setDraft({
            trackId,
            clipId: active.clipId,
            tool: 'lasso',
            lassoPoints: nextPts,
          });
        }
      } else if (spectralTool === 'comb') {
        if (endSec - startSec >= 0.12) {
          active.moved = true;
          const fundamentalHz = Math.max(SPEC_MIN_HZ, Math.min(4000, curHz));
          setDraft({
            trackId,
            clipId: active.clipId,
            tool: 'comb',
            comb: {
              startSec,
              endSec,
              fundamentalHz,
              harmonics: Math.max(1, Math.min(12, combHarmonics)),
              bandwidthHz: Math.max(18, Math.round(fundamentalHz * 0.08)),
            },
          });
        }
      }
      return;
    }

    if (active.kind === 'warpPin') {
      if (!active.historyPushed) {
        active.historyPushed = true;
        beginHistoryGesture();
      }
      const targetSec = clientToSec(e.clientX, active.rect, snapToGrid);
      const clampedTimeline = Math.max(
        active.clip.startTime + 0.02,
        Math.min(active.clip.startTime + active.clip.duration - 0.02, targetSec),
      );
      upsertClipWarpMarker(trackId, active.clip.id, {
        id: active.markerId,
        sourceSec: active.sourceSec,
        timelineSec: clampedTimeline,
      });
      const updatedClip = useDawStore
        .getState()
        .tracks.find((t) => t.id === trackId)
        ?.clips.find((c) => c.id === active.clip.id);
      if (updatedClip?.warpMarkers) {
        dspHost.setClipWarpMarkers(trackId, active.clip.id, updatedClip.warpMarkers, updatedClip.warpMode ?? 'elastic');
      }
      return;
    }

    if (active.kind === 'slip') {
      const spanSec = Math.max(0.01, viewEnd - viewStart);
      const dx = e.clientX - active.startX;
      const deltaSec = Number((-(dx / Math.max(1, active.rect.width)) * spanSec).toFixed(3));
      active.deltaSec = deltaSec;
      setSlipPreview({ clipId: active.clip.id, deltaSec });
      return;
    }

    if (active.kind === 'select') {
      const moveThreshold = e.pointerType === 'touch' || isCoarse ? 5 : 4;
      if (!active.moved && Math.abs(e.clientX - active.startX) < moveThreshold) return;
      clearHoldTimer();
      active.moved = true;
      const rawCurSec = clientToSec(e.clientX, active.rect, false);
      const snappedCurSec = snapToGrid ? clientToSec(e.clientX, active.rect, true) : rawCurSec;
      let start = Math.min(active.originSec, snappedCurSec);
      let end = Math.max(active.originSec, snappedCurSec);
      const minSpanSec = Math.min(0.2, Math.max(0.06, (viewEnd - viewStart) * 0.008));
      if (end - start < minSpanSec) {
        const rawStart = Math.min(active.rawOriginSec, rawCurSec);
        const rawEnd = Math.max(active.rawOriginSec, rawCurSec);
        if (rawEnd - rawStart >= minSpanSec) {
          start = rawStart;
          end = rawEnd;
        }
      }
      if (end - start >= minSpanSec) {
        onClearActiveExtracted?.();
        setSelection({
          start: Number(start.toFixed(2)),
          end: Number(end.toFixed(2)),
        });
      }
    }
  };

  const processDragUp = (
    e: { clientX: number; pointerId?: number },
    nativeEvent?: Event,
  ) => {
    const active = dragRef.current;
    const pointerId = e.pointerId ?? 0;
    if (!active || pointerId !== active.pointerId) return;
    if (nativeEvent) {
      if (handledPointerEventsRef.current.has(nativeEvent)) return;
      handledPointerEventsRef.current.add(nativeEvent);
    }
    clearHoldTimer();
    detachWindowDrag();
    dragRef.current = null;
    safeReleaseCapture(canvasRef.current, pointerId);

    if (active.kind === 'autoCurve') {
      setActiveCurvePointId(null);
      suppressTrailingClick();
      return;
    }

    if (active.kind === 'auto') {
      suppressTrailingClick();
      return;
    }

    if (active.kind === 'gainEnv') {
      setActiveGainEnv(null);
      suppressTrailingClick();
      return;
    }

    if (active.kind === 'warpPin') {
      setActiveWarpMarkerId(null);
      if (active.historyPushed) {
        endHistoryGesture('local:warp');
      }
      const latestClip = useDawStore
        .getState()
        .tracks.find((t) => t.id === trackId)
        ?.clips.find((c) => c.id === active.clip.id);
      if (latestClip?.warpMarkers) {
        dspHost.setClipWarpMarkers(trackId, latestClip.id, latestClip.warpMarkers, latestClip.warpMode ?? 'elastic');
      }
      suppressTrailingClick();
      return;
    }

    if (active.kind === 'sculptNode') {
      setActiveSculptNodeId(null);
      if (active.historyPushed) {
        endHistoryGesture('local:sculpt');
      }
      suppressTrailingClick();
      if (!active.moved) {
        selectTrack();
        const targetSec = clientToSec(e.clientX, active.rect, false);
        if (onSeek) onSeek(targetSec);
        else {
          dawEngine.seek(targetSec);
          setPlayhead(targetSec, true);
        }
      }
      return;
    }

    if (active.kind === 'sculptAnchor') {
      setActiveSculptAnchorId(null);
      setHeldSculptAnchor(null);
      if (active.historyPushed) {
        endHistoryGesture('local:sculpt');
      }
      suppressTrailingClick();
      if (!active.moved) {
        selectTrack();
        const targetSec = clientToSec(e.clientX, active.rect, false);
        if (onSeek) onSeek(targetSec);
        else {
          dawEngine.seek(targetSec);
          setPlayhead(targetSec, true);
        }
      }
      return;
    }

    if (active.kind === 'selectOrSculpt') {
      setHeldSculptAnchor(null);
      suppressTrailingClick();
      if (!active.moved && !active.held) {
        selectTrack();
        const targetSec = clientToSec(e.clientX, active.rect, false);
        if (onSeek) onSeek(targetSec);
        else {
          dawEngine.seek(targetSec);
          setPlayhead(targetSec, true);
        }
      }
      return;
    }

    if (active.kind === 'slip') {
      setSlipPreview(null);
      if (Math.abs(active.deltaSec) >= 0.01) {
        const buf = dawEngine.getClipAudioBuffer(trackId, active.clip.id);
        slipClipContent(trackId, active.clip.id, active.deltaSec, buf?.duration);
      }
      suppressTrailingClick();
      return;
    }

    suppressTrailingClick();
    if (active.kind === 'select' && (active.moved || active.held)) {
      return;
    }
    if ((active.kind === 'select' || active.kind === 'spectral') && !active.moved) {
      selectTrack();
      const targetSec = clientToSec(e.clientX, active.rect, false);
      if (onSeek) {
        onSeek(targetSec);
      } else {
        dawEngine.seek(targetSec);
        setPlayhead(targetSec, true);
      }
    }
  };

  const processDragCancel = (
    e: { pointerId?: number },
    nativeEvent?: Event,
  ) => {
    const active = dragRef.current;
    const pointerId = e.pointerId ?? 0;
    if (!active || pointerId !== active.pointerId) return;
    if (nativeEvent) {
      if (handledPointerEventsRef.current.has(nativeEvent)) return;
      handledPointerEventsRef.current.add(nativeEvent);
    }
    clearHoldTimer();
    detachWindowDrag();
    dragRef.current = null;
    safeReleaseCapture(canvasRef.current, pointerId);
    if (active.kind === 'autoCurve') setActiveCurvePointId(null);
    if (active.kind === 'warpPin') {
      setActiveWarpMarkerId(null);
      if (active.historyPushed) endHistoryGesture('local:warp');
    }
    if (active.kind === 'gainEnv') setActiveGainEnv(null);
    if (active.kind === 'slip') setSlipPreview(null);
    if (active.kind === 'sculptNode') {
      setActiveSculptNodeId(null);
      if (active.historyPushed) endHistoryGesture('local:sculpt');
    }
    if (active.kind === 'sculptAnchor') {
      setActiveSculptAnchorId(null);
      setHeldSculptAnchor(null);
      if (active.historyPushed) endHistoryGesture('local:sculpt');
    }
    if (active.kind === 'selectOrSculpt') setHeldSculptAnchor(null);
  };

  dragHandlersRef.current = {
    onMove: (ev) => processDragMove(ev, ev),
    onUp: (ev) => processDragUp(ev, ev),
    onCancel: (ev) => processDragCancel(ev, ev),
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const active = dragRef.current;
    if (active) {
      processDragMove(e, e.nativeEvent);
      return;
    }
    if (isClipLocked) {
      if (splitGuideSec !== null) setSplitGuideSec(null);
      if (hoverSculptPeak !== null) setHoverSculptPeak(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width > 0) {
      const hoverSec = clientToSec(e.clientX, rect, stageTool === 'split' && snapToGrid);
      const hovered = findClipAtTime(stageClips, hoverSec);
      setHoveredClipId(hovered?.id ?? null);
      if (stageTool === 'split') setSplitGuideSec(hoverSec);
      else if (splitGuideSec !== null) setSplitGuideSec(null);

      if (
        interactive &&
        !showAutomation &&
        spectralMode === 'wave' &&
        sculptMode === 'granular' &&
        (stageTool === 'sculpt' || stageTool === 'select') &&
        hovered
      ) {
        const cDur = Math.max(0.01, hovered.duration || 0.01);
        const clipRatio = Math.max(0, Math.min(1, (hoverSec - (hovered.startTime || 0)) / cDur));
        const localY = e.clientY - rect.top;
        const env = sampleClipEnvelopeAt(hovered, clipRatio, rect.height);
        const inside =
          stageTool === 'sculpt' ||
          (env.peakMag > 0.03 && localY >= env.topY - 7 && localY <= env.bottomY + 7);
        if (inside && env.peakMag > 0.02) {
          const polarity: 'both' | 'upper' | 'lower' =
            trackId === 'master' ? 'both' : localY < rect.height * 0.5 ? 'upper' : 'lower';
          const peakY = polarity === 'lower' ? env.lowerPeakY : env.upperPeakY;
          const spanSec = Math.max(0.001, viewEnd - viewStart);
          const clipPxW = Math.max(1, (cDur / spanSec) * rect.width);
          const ownAnchors = resolveClipOwnSculpt(hovered).anchors ?? [];
          const overCircle = ownAnchors.some((a) => {
            const dxPx = Math.abs((a.position - clipRatio) * clipPxW);
            const dyPx = Math.abs(localY - resolveAnchorCanvasY(a, rect.height));
            return dxPx <= 12 && dyPx <= 12;
          });
          setHoverSculptPeak((prev) =>
            prev &&
            prev.clipId === hovered.id &&
            Math.abs(prev.ratio - env.snappedRatio) < 0.002 &&
            Math.abs(prev.peakY - peakY) < 1 &&
            prev.overCircle === overCircle
              ? prev
              : { clipId: hovered.id, ratio: env.snappedRatio, peakY, polarity, overCircle },
          );
        } else if (hoverSculptPeak !== null) {
          setHoverSculptPeak(null);
        }
      } else if (hoverSculptPeak !== null) {
        setHoverSculptPeak(null);
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    processDragUp(e, e.nativeEvent);
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    processDragCancel(e, e.nativeEvent);
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!interactive) return;
    e.stopPropagation();
    if (pointerHandledClickRef.current) {
      pointerHandledClickRef.current = false;
      return;
    }
    selectTrack();
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width > 0) {
      const targetSec = clientToSec(e.clientX, rect, false);
      if (onSeek) {
        onSeek(targetSec);
      } else {
        dawEngine.seek(targetSec);
        setPlayhead(targetSec, true);
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!interactive || isClipLocked) return;
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();

    if (showAutomation && automationLane) {
      const hitPt = hitTestAutomationPoint(e.clientX, e.clientY, rect);
      if (hitPt) {
        removeAutomationPoint(trackId, automationLane.param, hitPt.id);
        return;
      }
      const hitMid = hitTestBezierHandle(e.clientX, e.clientY, rect);
      if (hitMid) {
        setAutomationPointCurve(trackId, automationLane.param, hitMid.pointId, 0);
        return;
      }
      return;
    }

    if (stageTool === 'select' && spectralMode === 'wave') {
      const hitEnv = hitTestClipGainNode(e.clientX, e.clientY, rect);
      if (hitEnv) {
        const remaining = hitEnv.points.filter((_, idx) => idx !== hitEnv.index);
        commitClipGainEnvelope(hitEnv.clip.id, remaining.length >= 2 ? remaining : []);
        return;
      }
    }

    // Double-click sculpt anchor -> delete anchor; double-click curve node / sculpt curve -> reset sculpt
    if ((stageTool === 'sculpt' || stageTool === 'select') && spectralMode === 'wave' && !showAutomation) {
      const clickSec = clientToSec(e.clientX, rect, false);
      const hitClip = findClipAtTime(stageClips, clickSec);
      if (hitClip) {
        const cDur = Math.max(0.01, hitClip.duration || 0.01);
        const clipRatio = Math.max(0, Math.min(1, (clickSec - (hitClip.startTime || 0)) / cDur));
        const spanSec = Math.max(0.001, viewEnd - viewStart);
        const clipPxW = Math.max(1, (cDur / spanSec) * rect.width);
        const ownSculpt = resolveClipOwnSculpt(hitClip);
        if (sculptMode === 'granular') {
          const hitTol = Math.max(0.009, 14 / clipPxW);
          const hitAnchor = (ownSculpt.anchors ?? []).find((a) => Math.abs(a.position - clipRatio) <= hitTol);
          if (hitAnchor) {
            beginHistoryGesture();
            pushHistory();
            commitClipOrTrackSculpt(hitClip, {
              mode: 'granular',
              anchors: (ownSculpt.anchors ?? []).filter((a) => a.id !== hitAnchor.id),
            });
            endHistoryGesture('local:sculpt');
            return;
          }
        } else if (sculptMode === 'curve') {
          const nodes = ownSculpt.nodes ?? [];
          const hitNode = resolveCurveNodePositions(nodes).find(
            ({ x: effPos }) => Math.abs((effPos - clipRatio) * clipPxW) <= 14,
          );
          if (hitNode || stageTool === 'sculpt') {
            if (stageClips.length > 1) {
              beginHistoryGesture();
              pushHistory();
              updateClipSculpt(trackId, hitClip.id, {
                nodes: DEFAULT_WAVE_SCULPT.nodes.map((n) => ({ ...n })),
              });
              endHistoryGesture('local:sculpt');
            } else {
              beginHistoryGesture();
              resetTrackSculpt(trackId);
              endHistoryGesture('local:sculpt');
            }
            return;
          }
        }
      }
    }

    if (stageTool === 'warp') {
      const clickSec = clientToSec(e.clientX, rect, snapToGrid);
      const hitClip = findClipAtTime(stageClips, clickSec);
      if (hitClip) {
        const sourceSec = timelineToSourceSec(hitClip, clickSec);
        const created = upsertClipWarpMarker(trackId, hitClip.id, {
          timelineSec: clickSec,
          sourceSec,
        });
        if (created) {
          const updatedClip = useDawStore
            .getState()
            .tracks.find((t) => t.id === trackId)
            ?.clips.find((c) => c.id === hitClip.id);
          if (updatedClip?.warpMarkers) {
            dspHost.setClipWarpMarkers(trackId, hitClip.id, updatedClip.warpMarkers, updatedClip.warpMode ?? 'elastic');
          }
          toast.success(`Warp pin added at ${formatTimecode(clickSec, true)}`);
        }
      }
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!interactive || isClipLocked) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const hitPin = hitTestWarpPin(e.clientX, rect);
    if (hitPin) {
      e.preventDefault();
      e.stopPropagation();
      removeClipWarpMarker(trackId, hitPin.clip.id, hitPin.marker.id);
      const updatedClip = useDawStore
        .getState()
        .tracks.find((t) => t.id === trackId)
        ?.clips.find((c) => c.id === hitPin.clip.id);
      const nextMarkers = updatedClip?.warpMarkers ?? [];
      dspHost.setClipWarpMarkers(trackId, hitPin.clip.id, nextMarkers, updatedClip?.warpMode);
      toast.message('Warp pin removed');
    }
  };

  const zoomWheelRef = useRef(onZoomWheel);
  zoomWheelRef.current = onZoomWheel;
  const wheelSculptRef = useRef({
    stageClips,
    viewStart,
    viewEnd,
    spectralMode,
    showAutomation,
    sculptMode,
    isClipLocked,
    resolveClipOwnSculpt,
    commitClipOrTrackSculpt,
    pushHistory,
  });
  wheelSculptRef.current = {
    stageClips,
    viewStart,
    viewEnd,
    spectralMode,
    showAutomation,
    sculptMode,
    isClipLocked,
    resolveClipOwnSculpt,
    commitClipOrTrackSculpt,
    pushHistory,
  };
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    return bindWheel(canvas, (e) => {
      // Alt+Wheel over a granular sculpt anchor adjusts its radius
      const ws = wheelSculptRef.current;
      if (
        !ws.isClipLocked &&
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        ws.spectralMode === 'wave' &&
        !ws.showAutomation &&
        ws.sculptMode === 'granular'
      ) {
        const rect = canvas.getBoundingClientRect();
        if (rect.width > 0) {
          const spanSec = Math.max(0.001, ws.viewEnd - ws.viewStart);
          const clickSec = ws.viewStart + ((e.clientX - rect.left) / rect.width) * spanSec;
          const hitClip = findClipAtTime(ws.stageClips, clickSec);
          if (hitClip) {
            const cDur = Math.max(0.01, hitClip.duration || 0.01);
            const clipRatio = Math.max(0, Math.min(1, (clickSec - (hitClip.startTime || 0)) / cDur));
            const clipPxW = Math.max(1, (cDur / spanSec) * rect.width);
            const own = ws.resolveClipOwnSculpt(hitClip);
            const tol = Math.max(0.01, 18 / clipPxW);
            const target = (own.anchors ?? []).find((a) => Math.abs(a.position - clipRatio) <= tol);
            if (target) {
              e.preventDefault();
              const dir = e.deltaY < 0 ? 1 : -1;
              const prevRadius = target.radius || GESTURE_CONFIG.defaultAnchorRadius;
              const nextRadius = Math.max(
                GESTURE_CONFIG.minAnchorRadius,
                Math.min(
                  GESTURE_CONFIG.maxAnchorRadius,
                  Number((prevRadius + dir * GESTURE_CONFIG.wheelRadiusStep).toFixed(4)),
                ),
              );
              if (Math.abs(nextRadius - prevRadius) > 1e-6) {
                beginHistoryGesture();
                ws.pushHistory();
                ws.commitClipOrTrackSculpt(hitClip, {
                  mode: 'granular',
                  anchors: (own.anchors ?? []).map((a) =>
                    a.id === target.id ? { ...a, radius: nextRadius } : a,
                  ),
                });
                endHistoryGesture('local:sculpt');
              }
              return;
            }
          }
        }
      }

      const onZoom = zoomWheelRef.current;
      if (!onZoom || (!e.ctrlKey && !e.metaKey)) return;
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const ratio =
        rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0.5;
      onZoom(e.deltaY, ratio);
    });
  }, []);

  const span = Math.max(0.01, viewEnd - viewStart);
  const showClipHandles =
    interactive && !isClipLocked && !showAutomation && spectralMode === 'wave' && stageTool === 'select' && cssH >= 32;

  const startHandleDrag = (
    e: React.PointerEvent<HTMLButtonElement>,
    kind: 'fadeIn' | 'fadeOut' | 'fadeInCurve' | 'fadeOutCurve' | 'clipGain' | 'touchFade',
    targetClip: DAWClip,
  ) => {
    if (isClipLocked || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const handleEl = e.currentTarget;
    const pointerId = e.pointerId;
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const originFadeIn = targetClip.fadeIn ?? 0;
    const originFadeOut = targetClip.fadeOut ?? 0;
    const originInShape = targetClip.fadeInShape ?? 0;
    const originInBend = targetClip.fadeInBend ?? 0;
    const originOutShape = targetClip.fadeOutShape ?? 0;
    const originOutBend = targetClip.fadeOutBend ?? 0;
    const originGainDb = targetClip.gainDb ?? 0;
    let moved = false;

    safeSetCapture(handleEl, pointerId);

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startClientX;
      const dy = startClientY - ev.clientY;
      if (!moved && Math.hypot(dx, dy) >= 3) {
        moved = true;
      }

      if (kind === 'fadeIn') {
        if (ev.shiftKey) {
          const nextShape = Math.max(-1, Math.min(1, originInShape + dy / 56));
          const nextBend = Math.max(0, Math.min(1, originInBend + dx / 84));
          applyClipFadeLive(targetClip, {
            fadeIn: originFadeIn,
            fadeOut: originFadeOut,
            fadeInShape: nextShape,
            fadeInBend: nextBend,
          });
          setActiveFadeDrag({
            clipId: targetClip.id,
            side: 'in',
            label: `IN ${originFadeIn.toFixed(2)}s · C ${nextShape >= 0 ? '+' : ''}${nextShape.toFixed(2)} · S ${nextBend.toFixed(2)}`,
          });
        } else {
          const sec = clientToSec(ev.clientX, rect, false);
          const nextIn = Math.max(0, Math.min(targetClip.duration - originFadeOut, sec - targetClip.startTime));
          applyClipFadeLive(targetClip, { fadeIn: nextIn, fadeOut: originFadeOut });
          setActiveFadeDrag({
            clipId: targetClip.id,
            side: 'in',
            label: `IN ${nextIn.toFixed(2)}s`,
          });
        }
      } else if (kind === 'fadeOut') {
        if (ev.shiftKey) {
          const nextShape = Math.max(-1, Math.min(1, originOutShape + dy / 56));
          const nextBend = Math.max(0, Math.min(1, originOutBend - dx / 84));
          applyClipFadeLive(targetClip, {
            fadeIn: originFadeIn,
            fadeOut: originFadeOut,
            fadeOutShape: nextShape,
            fadeOutBend: nextBend,
          });
          setActiveFadeDrag({
            clipId: targetClip.id,
            side: 'out',
            label: `OUT ${originFadeOut.toFixed(2)}s · C ${nextShape >= 0 ? '+' : ''}${nextShape.toFixed(2)} · S ${nextBend.toFixed(2)}`,
          });
        } else {
          const sec = clientToSec(ev.clientX, rect, false);
          const cEnd = targetClip.startTime + targetClip.duration;
          const nextOut = Math.max(0, Math.min(targetClip.duration - originFadeIn, cEnd - sec));
          applyClipFadeLive(targetClip, { fadeIn: originFadeIn, fadeOut: nextOut });
          setActiveFadeDrag({
            clipId: targetClip.id,
            side: 'out',
            label: `OUT ${nextOut.toFixed(2)}s`,
          });
        }
      } else if (kind === 'fadeInCurve') {
        const nextShape = ev.shiftKey
          ? originInShape
          : Math.max(-1, Math.min(1, originInShape + dy / 48));
        const nextBend = ev.shiftKey
          ? Math.max(0, Math.min(1, originInBend + (dy + dx) / 72))
          : Math.max(0, Math.min(1, originInBend + dx / 72));
        applyClipFadeLive(targetClip, {
          fadeIn: originFadeIn,
          fadeOut: originFadeOut,
          fadeInShape: nextShape,
          fadeInBend: nextBend,
        });
        setActiveFadeDrag({
          clipId: targetClip.id,
          side: 'in',
          label: `IN C ${nextShape >= 0 ? '+' : ''}${nextShape.toFixed(2)} · S ${nextBend.toFixed(2)}`,
        });
      } else if (kind === 'fadeOutCurve') {
        const nextShape = ev.shiftKey
          ? originOutShape
          : Math.max(-1, Math.min(1, originOutShape + dy / 48));
        const nextBend = ev.shiftKey
          ? Math.max(0, Math.min(1, originOutBend + (dy - dx) / 72))
          : Math.max(0, Math.min(1, originOutBend - dx / 72));
        applyClipFadeLive(targetClip, {
          fadeIn: originFadeIn,
          fadeOut: originFadeOut,
          fadeOutShape: nextShape,
          fadeOutBend: nextBend,
        });
        setActiveFadeDrag({
          clipId: targetClip.id,
          side: 'out',
          label: `OUT C ${nextShape >= 0 ? '+' : ''}${nextShape.toFixed(2)} · S ${nextBend.toFixed(2)}`,
        });
      } else if (kind === 'touchFade') {
        if (!moved) return;
        const maxEach = Math.max(0.05, targetClip.duration * 0.48);
        const baseFade = Math.max(originFadeIn, originFadeOut);
        const nextDur = Math.max(0, Math.min(maxEach, baseFade + (dx / Math.max(80, rect.width * 0.45)) * Math.min(4, maxEach)));
        const nextBend = Math.max(0, Math.min(1, originInBend + dy / 72));
        applyClipFadeLive(targetClip, {
          fadeIn: nextDur,
          fadeOut: nextDur,
          fadeInBend: nextBend,
          fadeOutBend: nextBend,
        });
        setActiveFadeDrag({
          clipId: targetClip.id,
          side: 'in',
          label: `FADE ${nextDur.toFixed(2)}s · S ${nextBend.toFixed(2)}`,
        });
      } else {
        const nextDb = originGainDb + dy * 0.25;
        applyClipGainLive(targetClip, nextDb);
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      safeReleaseCapture(handleEl, pointerId);
      setActiveFadeDrag(null);
      if (kind === 'touchFade' && !moved) {
        const maxEach = Math.max(0.05, targetClip.duration * 0.45);
        const cur = Math.max(originFadeIn, originFadeOut);
        const steps = [0, Math.min(0.25, maxEach), Math.min(0.75, maxEach), Math.min(1.5, maxEach)];
        const next = steps.find((s) => s > cur + 0.04) ?? 0;
        const bend = next > 0 ? Math.max(0.35, originInBend) : 0;
        applyClipFadeLive(targetClip, {
          fadeIn: next,
          fadeOut: next,
          fadeInBend: bend,
          fadeOutBend: bend,
        });
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const fxPopoverClip =
    !isClipLocked && fxPopoverClipId
      ? stageClips.find((c) => c.id === fxPopoverClipId) ?? null
      : null;

  return (
    <div
      ref={wrapRef}
      data-frozen={isClipLocked ? 'true' : undefined}
      data-readonly={isClipLocked ? 'true' : undefined}
      className={`c1-stage-wave${showAutomation ? ' is-auto-priority' : ''}${isClipLocked ? ' is-frozen' : ''}`}
      onPointerLeave={() => {
        setHoveredClipId(null);
        setSplitGuideSec(null);
        setHoverSculptPeak(null);
      }}
    >
      <canvas
        ref={gpuCanvasRef}
        className="c1-stage-wave-gpu"
        style={hasCompositeWave ? { opacity: 0 } : undefined}
        aria-hidden="true"
      />
      <canvas
        ref={canvasRef}
        data-guide={guideAnchor}
        className={`c1-stage-wave-canvas ${
          showAutomation
            ? 'is-auto'
            : spectralMode !== 'wave'
              ? 'is-spec'
              : stageTool === 'sculpt' ||
                  hoverSculptPeak?.overCircle ||
                  heldSculptAnchor !== null ||
                  activeSculptAnchorId !== null ||
                  activeSculptNodeId !== null
                ? 'is-sculpt'
                : stageTool === 'split'
                  ? 'is-split'
                  : stageTool === 'warp'
                    ? 'is-warp'
                    : stageTool === 'slip'
                      ? 'is-slip'
                      : ''
        }`}
        onClick={handleCanvasClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
      />

      {/* Interactive Per-Clip S-Curve Fade Handles, Pre-FX Gain, Per-Clip FX Badge & 44×44px Touch Chips */}
      {showClipHandles && (
        <div className="c1-clip-handles-layer">
          {stageClips.map((c) => {
            const cStart = c.startTime || 0;
            const cEnd = cStart + (c.duration || 0);
            if (cEnd <= viewStart || cStart >= viewEnd) return null;
            const x0Pct = Math.max(0, Math.min(100, ((cStart - viewStart) / span) * 100));
            const x1Pct = Math.max(0, Math.min(100, ((cEnd - viewStart) / span) * 100));
            const widthPx = ((x1Pct - x0Pct) / 100) * cssW;
            if (widthPx < 28) return null;

            const fadeInSec = c.fadeIn ?? 0;
            const fadeOutSec = c.fadeOut ?? 0;
            const curve: FadeCurve = c.fadeCurve ?? 'equalPower';
            const inShape = c.fadeInShape ?? 0;
            const inBend = c.fadeInBend ?? 0;
            const outShape = c.fadeOutShape ?? 0;
            const outBend = c.fadeOutBend ?? 0;

            const fadeInPct = Math.max(
              x0Pct,
              Math.min(x1Pct, ((cStart + fadeInSec - viewStart) / span) * 100),
            );
            const fadeOutPct = Math.max(
              x0Pct,
              Math.min(x1Pct, ((cEnd - fadeOutSec - viewStart) / span) * 100),
            );
            const fadeInPx = ((fadeInPct - x0Pct) / 100) * cssW;
            const fadeOutPx = ((x1Pct - fadeOutPct) / 100) * cssW;
            const midInPct = (x0Pct + fadeInPct) * 0.5;
            const midOutPct = (fadeOutPct + x1Pct) * 0.5;
            const midInTopPct =
              (1 - evaluateFadeGain(0.5, curve, false, inShape, inBend)) * 100;
            const midOutTopPct =
              (1 - evaluateFadeGain(0.5, curve, true, outShape, outBend)) * 100;

            const gainDb = c.gainDb ?? 0;
            const clipFxCount = c.devices?.length ?? 0;
            const showGainPill = hoveredClipId === c.id || isFocused || Math.abs(gainDb) >= 0.1;
            const showTouchChips = isFocused && widthPx >= 104 && cssH >= 36 && (isCoarse || cssW <= 420);
            const showClipFxBadge =
              !showTouchChips &&
              widthPx >= 132 &&
              (hoveredClipId === c.id || clipFxCount > 0 || fxPopoverClipId === c.id);
            const activeDragLabel = activeFadeDrag?.clipId === c.id ? activeFadeDrag.label : null;
            const fxBadgeLeftPct = Math.min(
              (x0Pct + x1Pct) * 0.5 - 8,
              Math.max(x0Pct + 4, fadeInPct + 4),
            );

            return (
              <React.Fragment key={`handles-${c.id}`}>
                <Tooltip
                  title={`Fade In (${fadeInSec.toFixed(2)}s)`}
                  description="Drag to resize · Shift-drag for curve/S-bend · Double-click to cycle curve"
                >
                  <button
                    type="button"
                    className={`c1-clip-fade-handle is-in ${fadeInSec > 0.01 ? 'is-active' : ''}`}
                    style={{ left: `${fadeInPct}%` }}
                    aria-label={`Fade in handle for ${c.name}`}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      applyClipFadeLive(c, {
                        fadeIn: fadeInSec,
                        fadeOut: fadeOutSec,
                        fadeCurve: nextFadeCurve(c.fadeCurve),
                        fadeInShape: 0,
                        fadeInBend: 0,
                      });
                    }}
                    onPointerDown={(e) => startHandleDrag(e, 'fadeIn', c)}
                  />
                </Tooltip>

                {fadeInSec > 0.01 && fadeInPx >= 18 && (
                  <Tooltip
                    title={`Fade-In Shape (${inShape >= 0 ? '+' : ''}${inShape.toFixed(2)} · S ${inBend.toFixed(2)})`}
                    description="Drag up/down for curvature · Drag left/right or Shift-drag for S-curve bend · Double-click to reset"
                  >
                    <button
                      type="button"
                      className={`c1-clip-curve-handle is-in ${
                        Math.abs(inShape) > 0.02 || inBend > 0.02 || activeFadeDrag?.clipId === c.id
                          ? 'is-active'
                          : ''
                      }`}
                      style={{
                        left: `${midInPct}%`,
                        top: `${Math.max(12, Math.min(88, midInTopPct))}%`,
                      }}
                      aria-label={`Fade in S-curve handle for ${c.name}`}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        applyClipFadeLive(c, { fadeInShape: 0, fadeInBend: 0 });
                      }}
                      onPointerDown={(e) => startHandleDrag(e, 'fadeInCurve', c)}
                    />
                  </Tooltip>
                )}

                <Tooltip
                  title={`Fade Out (${fadeOutSec.toFixed(2)}s)`}
                  description="Drag to resize · Shift-drag for curve/S-bend · Double-click to cycle curve"
                >
                  <button
                    type="button"
                    className={`c1-clip-fade-handle is-out ${fadeOutSec > 0.01 ? 'is-active' : ''}`}
                    style={{ left: `${fadeOutPct}%` }}
                    aria-label={`Fade out handle for ${c.name}`}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      applyClipFadeLive(c, {
                        fadeIn: fadeInSec,
                        fadeOut: fadeOutSec,
                        fadeCurve: nextFadeCurve(c.fadeCurve),
                        fadeOutShape: 0,
                        fadeOutBend: 0,
                      });
                    }}
                    onPointerDown={(e) => startHandleDrag(e, 'fadeOut', c)}
                  />
                </Tooltip>

                {fadeOutSec > 0.01 && fadeOutPx >= 18 && (
                  <Tooltip
                    title={`Fade-Out Shape (${outShape >= 0 ? '+' : ''}${outShape.toFixed(2)} · S ${outBend.toFixed(2)})`}
                    description="Drag up/down for curvature · Drag left/right or Shift-drag for S-curve bend · Double-click to reset"
                  >
                    <button
                      type="button"
                      className={`c1-clip-curve-handle is-out ${
                        Math.abs(outShape) > 0.02 || outBend > 0.02 || activeFadeDrag?.clipId === c.id
                          ? 'is-active'
                          : ''
                      }`}
                      style={{
                        left: `${midOutPct}%`,
                        top: `${Math.max(12, Math.min(88, midOutTopPct))}%`,
                      }}
                      aria-label={`Fade out S-curve handle for ${c.name}`}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        applyClipFadeLive(c, { fadeOutShape: 0, fadeOutBend: 0 });
                      }}
                      onPointerDown={(e) => startHandleDrag(e, 'fadeOutCurve', c)}
                    />
                  </Tooltip>
                )}

                {activeDragLabel && (
                  <span
                    className="c1-clip-fade-readout"
                    style={{ left: `${(x0Pct + x1Pct) * 0.5}%` }}
                  >
                    {activeDragLabel}
                  </span>
                )}

                {showClipFxBadge && fxBadgeLeftPct > x0Pct + 1 && (
                  <Tooltip
                    title={clipFxCount > 0 ? `Clip FX (${clipFxCount} active)` : 'Clip FX'}
                    description="Toggle per-clip insert effects · Shift-click waveform to add gain envelope points"
                  >
                    <button
                      ref={fxPopoverClipId === c.id ? fxBtnAnchorRef : undefined}
                      type="button"
                      className={`c1-clip-gain-pill ${clipFxCount > 0 || fxPopoverClipId === c.id ? 'is-active' : ''}`}
                      style={{ left: `${fxBadgeLeftPct}%` }}
                      aria-label={`Clip FX for ${c.name}`}
                      aria-haspopup="menu"
                      aria-expanded={fxPopoverClipId === c.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        fxBtnAnchorRef.current = e.currentTarget;
                        setFxPopoverClipId((prev) => (prev === c.id ? null : c.id));
                      }}
                    >
                      {clipFxCount > 0 ? `FX ${clipFxCount}` : 'FX'}
                    </button>
                  </Tooltip>
                )}

                {!showTouchChips && showGainPill && widthPx >= 64 && (
                  <Tooltip
                    title={`Clip Gain (${formatClipGainDb(gainDb)})`}
                    description="Drag up/down to trim clip gain · Shift-click clip to add envelope points · Double-click to reset"
                  >
                    <button
                      type="button"
                      className={`c1-clip-gain-pill ${Math.abs(gainDb) >= 0.1 ? 'is-active' : ''}`}
                      style={{ left: `${(x0Pct + x1Pct) * 0.5}%` }}
                      aria-label={`Clip gain for ${c.name}`}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        applyClipGainLive(c, 0);
                      }}
                      onPointerDown={(e) => startHandleDrag(e, 'clipGain', c)}
                    >
                      {formatClipGainDb(gainDb)}
                    </button>
                  </Tooltip>
                )}

                {showTouchChips && (
                  <div
                    className="c1-clip-touch-chips"
                    style={{ right: `${Math.max(1, 100 - x1Pct + 1)}%` }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className={`c1-clip-touch-chip is-fade ${
                        fadeInSec > 0.01 || fadeOutSec > 0.01 ? 'is-active' : ''
                      }`}
                      aria-label={`Adjust fades for ${c.name}`}
                      onPointerDown={(e) => startHandleDrag(e, 'touchFade', c)}
                    >
                      {fadeInSec > 0.01 || fadeOutSec > 0.01
                        ? `FADE ${Math.max(fadeInSec, fadeOutSec).toFixed(1)}s`
                        : 'FADE'}
                    </button>
                    <button
                      type="button"
                      className={`c1-clip-touch-chip is-gain ${Math.abs(gainDb) >= 0.1 ? 'is-active' : ''}`}
                      aria-label={`Adjust clip gain for ${c.name}`}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        applyClipGainLive(c, 0);
                      }}
                      onPointerDown={(e) => startHandleDrag(e, 'clipGain', c)}
                    >
                      {Math.abs(gainDb) < 0.05
                        ? '+0.0'
                        : `${gainDb > 0 ? '+' : ''}${gainDb.toFixed(1)}`}
                    </button>
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>
      )}

      {fxPopoverClip && (() => {
        const eqDev = fxPopoverClip.devices?.find((d) => d.kind === 'eq');
        const compDev = fxPopoverClip.devices?.find((d) => d.kind === 'comp');
        const satDev = fxPopoverClip.devices?.find((d) => d.kind === 'saturator');
        const excDev = fxPopoverClip.devices?.find((d) => d.kind === 'exciter');
        const filterDev = fxPopoverClip.devices?.find((d) => d.kind === 'filter');
        const delayDev = fxPopoverClip.devices?.find((d) => d.kind === 'delay');
        const revDev = fxPopoverClip.devices?.find((d) => d.kind === 'reverb');

        const clipFxGainDb = Number(eqDev?.params?.outputDb ?? 0);
        const clipFxHpfHz = Number(eqDev?.params?.hpfHz ?? 20);
        const clipFxTiltDb = Number(eqDev?.params?.b2Gain ?? 0);

        const clipCompThresh = Number(compDev?.params?.threshold ?? -18);
        const clipCompRatio = Number(compDev?.params?.ratio ?? 3);
        const clipCompMix = Number(compDev?.params?.mix ?? 1);

        const clipSatDrive = Number(satDev?.params?.drive ?? 0);
        const clipSatTone = Number(satDev?.params?.tone ?? 0.5);
        const clipSatWet = Number(satDev?.params?.wet ?? 1);

        const clipExcDrive = Number(excDev?.params?.drive ?? 0.45);
        const clipExcAir = Number(excDev?.params?.airMix ?? 0.35);
        const clipExcCutoff = Number(excDev?.params?.cutoffHz ?? 7500);

        const clipFiltMode = String(filterDev?.params?.mode ?? 'lowpass');
        const clipFiltCutoff = Number(filterDev?.params?.cutoff ?? 20000);
        const clipFiltRes = Number(filterDev?.params?.resonance ?? 1);

        const clipDlyDiv = String(delayDev?.params?.division ?? '1/8');
        const clipDlyFdbk = Number(delayDev?.params?.feedback ?? 0.35);
        const clipDlyWet = Number(delayDev?.params?.wet ?? 0.25);

        const clipRevDecay = Number(revDev?.params?.decay ?? 2.2);
        const clipRevSize = Number(revDev?.params?.size ?? 0.65);
        const clipRevWet = Number(revDev?.params?.wet ?? 0.25);

        const activeSpec =
          CLIP_FX_CATALOG.find((item) => item.kind === selectedClipFxKind) ?? CLIP_FX_CATALOG[0];
        const activeKind = activeSpec.kind;
        const activeEnabled = Boolean(fxPopoverClip.devices?.some((d) => d.kind === activeKind));

        return (
          <Popover
            open
            onClose={() => setFxPopoverClipId(null)}
            anchorRef={fxBtnAnchorRef}
            placement="bottom"
            align="start"
            className="c1-hdr-menu"
            role="menu"
            ariaLabel={`Clip effects for ${fxPopoverClip.name}`}
          >
            <div className="wb-zone-bar" role="group" aria-label="Clip warp actions">
              <button
                type="button"
                className="wb-btn-xs is-cyan"
                onClick={() => void handleAutoWarpClip(fxPopoverClip)}
              >
                AUTO WARP
              </button>
              <button
                type="button"
                className="wb-btn-xs is-amber"
                onClick={() => void handleSliceTransients(fxPopoverClip)}
              >
                SLICE TRANSIENTS
              </button>
            </div>

            <div className="wb-pill-strip" role="group" aria-label="Clip warp mode">
              {(
                [
                  { id: 'off', label: 'OFF' },
                  { id: 'transient', label: 'TRANSIENT' },
                  { id: 'polyphonic', label: 'POLY' },
                  { id: 'solo', label: 'SOLO' },
                ] as const
              ).map((wm) => {
                const curMode = fxPopoverClip.warpMode;
                const active =
                  (wm.id === 'off' && (curMode === 'off' || curMode === 'repitch' || (!curMode && !(fxPopoverClip.warpMarkers?.length)))) ||
                  (wm.id === 'transient' && (curMode === 'transient' || curMode === 'sliced')) ||
                  (wm.id === 'polyphonic' && (curMode === 'polyphonic' || curMode === 'elastic' || curMode === 'granular' || (!curMode && Boolean(fxPopoverClip.warpMarkers?.length)))) ||
                  (wm.id === 'solo' && (curMode === 'solo' || curMode === 'spectral'));
                return (
                  <button
                    key={wm.id}
                    type="button"
                    aria-pressed={active}
                    className={`wb-preset-pill ${active ? 'active' : ''}`}
                    onClick={() => setClipWarpMode(trackId, fxPopoverClip.id, wm.id)}
                  >
                    {wm.label}
                  </button>
                );
              })}
            </div>

            <div className="wb-pill-strip" role="tablist" aria-label="Per-clip FX selector">
              {CLIP_FX_CATALOG.map((item) => {
                const isInserted = Boolean(fxPopoverClip.devices?.some((d) => d.kind === item.kind));
                const isSelected = activeKind === item.kind;
                return (
                  <button
                    key={item.kind}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`wb-preset-pill ${isSelected || isInserted ? 'active' : ''}`}
                    onClick={() => setSelectedClipFxKind(item.kind)}
                  >
                    {item.short}
                  </button>
                );
              })}
            </div>

            <div className="wb-zone-bar">
              <span className="wb-zone-pill">{activeSpec.label}</span>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={activeEnabled}
                className={`wb-btn-xs ${activeEnabled ? 'is-cyan' : ''}`}
                onClick={() => toggleClipFx(fxPopoverClip, activeKind)}
              >
                {activeEnabled ? 'ON' : 'OFF'}
              </button>
            </div>

            {activeKind === 'eq' && (
              <>
                <label className="wb-zone-ctrl">
                  <span>GAIN {clipFxGainDb >= 0 ? '+' : ''}{clipFxGainDb.toFixed(1)}dB</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX gain"
                    min={-18}
                    max={12}
                    step={0.5}
                    value={clipFxGainDb}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'eq', { outputDb: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>HPF {Math.round(clipFxHpfHz)}Hz</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX high-pass filter"
                    min={20}
                    max={600}
                    step={5}
                    value={clipFxHpfHz}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'eq', { hpfHz: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>TILT {clipFxTiltDb >= 0 ? '+' : ''}{clipFxTiltDb.toFixed(1)}dB</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX spectral tilt"
                    min={-9}
                    max={9}
                    step={0.5}
                    value={clipFxTiltDb}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'eq', {
                        b2Enabled: true,
                        b2Type: 'tilt',
                        b2Freq: 1000,
                        b2Gain: Number(e.target.value),
                      })
                    }
                  />
                </label>
              </>
            )}

            {activeKind === 'comp' && (
              <>
                <label className="wb-zone-ctrl">
                  <span>THRESH {clipCompThresh.toFixed(1)}dB</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX compressor threshold"
                    min={-48}
                    max={0}
                    step={0.5}
                    value={clipCompThresh}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'comp', { threshold: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>RATIO {clipCompRatio.toFixed(1)}:1</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX compressor ratio"
                    min={1}
                    max={20}
                    step={0.5}
                    value={clipCompRatio}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'comp', { ratio: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>MIX {Math.round(clipCompMix * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX compressor mix"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clipCompMix}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'comp', { mix: Number(e.target.value) })
                    }
                  />
                </label>
              </>
            )}

            {activeKind === 'saturator' && (
              <>
                <label className="wb-zone-ctrl">
                  <span>DRIVE {Math.round(clipSatDrive * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX saturation drive"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clipSatDrive}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'saturator', {
                        drive: Number(e.target.value),
                        wet: Number(e.target.value) > 0.01 ? clipSatWet : 0,
                      })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>TONE {Math.round(clipSatTone * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX saturation tone"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clipSatTone}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'saturator', { tone: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>MIX {Math.round(clipSatWet * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX saturation mix"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clipSatWet}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'saturator', { wet: Number(e.target.value) })
                    }
                  />
                </label>
              </>
            )}

            {activeKind === 'exciter' && (
              <>
                <label className="wb-zone-ctrl">
                  <span>DRIVE {Math.round(clipExcDrive * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX exciter drive"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clipExcDrive}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'exciter', { drive: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>AIR {Math.round(clipExcAir * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX exciter air"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clipExcAir}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'exciter', { airMix: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>CUTOFF {(clipExcCutoff / 1000).toFixed(1)}k</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX exciter cutoff"
                    min={2500}
                    max={14000}
                    step={100}
                    value={clipExcCutoff}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'exciter', { cutoffHz: Number(e.target.value) })
                    }
                  />
                </label>
              </>
            )}

            {activeKind === 'filter' && (
              <>
                <label className="wb-zone-ctrl">
                  <span>MODE</span>
                  <select
                    className="wb-mini-select"
                    aria-label="Clip FX filter mode"
                    value={clipFiltMode}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'filter', { mode: e.target.value, wet: 1 })
                    }
                  >
                    <option value="lowpass">Lowpass</option>
                    <option value="bandpass">Bandpass</option>
                    <option value="highpass">Highpass</option>
                  </select>
                </label>
                <label className="wb-zone-ctrl">
                  <span>CUTOFF {clipFiltCutoff >= 1000 ? `${(clipFiltCutoff / 1000).toFixed(1)}k` : `${Math.round(clipFiltCutoff)}Hz`}</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX low-pass filter"
                    min={80}
                    max={20000}
                    step={100}
                    value={clipFiltCutoff}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'filter', {
                        mode: clipFiltMode,
                        cutoff: Number(e.target.value),
                        wet: 1,
                      })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>RES {clipFiltRes.toFixed(1)}</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX filter resonance"
                    min={0.5}
                    max={12}
                    step={0.1}
                    value={clipFiltRes}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'filter', {
                        mode: clipFiltMode,
                        resonance: Number(e.target.value),
                        wet: 1,
                      })
                    }
                  />
                </label>
              </>
            )}

            {activeKind === 'delay' && (
              <>
                <label className="wb-zone-ctrl">
                  <span>SYNC</span>
                  <select
                    className="wb-mini-select"
                    aria-label="Clip FX delay division"
                    value={clipDlyDiv}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'delay', { division: e.target.value })
                    }
                  >
                    <option value="1/16">1/16</option>
                    <option value="1/8">1/8</option>
                    <option value="1/8D">1/8D</option>
                    <option value="1/4">1/4</option>
                  </select>
                </label>
                <label className="wb-zone-ctrl">
                  <span>FDBK {Math.round(clipDlyFdbk * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX delay feedback"
                    min={0}
                    max={0.9}
                    step={0.02}
                    value={clipDlyFdbk}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'delay', { feedback: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>WET {Math.round(clipDlyWet * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX delay wet"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clipDlyWet}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'delay', { wet: Number(e.target.value) })
                    }
                  />
                </label>
              </>
            )}

            {activeKind === 'reverb' && (
              <>
                <label className="wb-zone-ctrl">
                  <span>DECAY {clipRevDecay.toFixed(1)}s</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX reverb decay"
                    min={0.2}
                    max={8}
                    step={0.1}
                    value={clipRevDecay}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'reverb', { decay: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>SIZE {Math.round(clipRevSize * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX reverb size"
                    min={0.1}
                    max={1}
                    step={0.02}
                    value={clipRevSize}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'reverb', { size: Number(e.target.value) })
                    }
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>WET {Math.round(clipRevWet * 100)}%</span>
                  <input
                    type="range"
                    className="wb-zone-slider"
                    aria-label="Clip FX reverb wet"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clipRevWet}
                    onChange={(e) =>
                      updateClipFxParams(fxPopoverClip, 'reverb', { wet: Number(e.target.value) })
                    }
                  />
                </label>
              </>
            )}
          </Popover>
        );
      })()}
    </div>
  );
};
