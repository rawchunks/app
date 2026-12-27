import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlignHorizontalJustifyCenter, Mic2, RefreshCw, RotateCcw, Sparkles } from 'lucide-react';
import { dawEngine } from '@/lib/daw/engine';
import type { SessionState } from '@/lib/daw/engine/context';
import { dspHost } from '@/lib/daw/host';
import { clearSpectrograms } from '@/lib/daw/render/gl';
import { clearWavePyramids } from '@/lib/daw/render/wave';
import { useDawStore } from '@/lib/daw/store';
import {
  createDefaultAuxReturns,
  createDefaultBus,
  createDefaultDevice,
  type DAWClip,
  type DAWTrack,
  type PitchBlob,
} from '@/lib/daw/types';
import { opfsStore } from '@/lib/daw/worker/pool';
import { createAudioBufferFromChannels } from '@/components/daw/clip/stage';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { colorAlpha, readPluginPalette } from '@/components/daw/theme';
import {
  ActiveInstrumentRow,
  EmptyInstrumentCard,
  InstrumentInstanceSwitcher,
  InstrumentModalTabs,
  useModalTabSwitch,
} from './shared';
import { midiToPitch, ROOT_NAMES, SCALES, snapMidiToScale, type Scale } from './transform';

export type BlobTool = 'pitch' | 'drift' | 'vibrato' | 'formant' | 'gain' | 'split';

const BLOB_TOOLS: ReadonlyArray<{ id: BlobTool; label: string; desc: string }> = [
  { id: 'pitch', label: 'Pitch', desc: 'Drag voiced notes vertically to tune pitch' },
  { id: 'drift', label: 'Drift', desc: 'Drag vertically to flatten or loosen note pitch drift' },
  { id: 'vibrato', label: 'Vibrato', desc: 'Drag vertically to scale natural vocal vibrato depth' },
  { id: 'formant', label: 'Formant', desc: 'Drag vertically to shift vocal timbre without changing pitch' },
  { id: 'gain', label: 'Gain', desc: 'Drag vertically to level individual notes and breaths' },
  { id: 'split', label: 'Split Sibilant', desc: 'Click inside a blob to split off or lock unpitched sibilants' },
];

const MIDI_MIN = 42;
const MIDI_MAX = 84;
const PITCH_COL_W = 42;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

const CONTOUR_MAX_POINTS = 48;

function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Extracts per-frame f0 deviation in semitones (`frameMidi - blob.origMidi`)
 * directly from the resident PCM `AudioBuffer` using YIN CMND autocorrelation
 * with parabolic lag refinement. Returns `null` if the clip buffer lacks enough
 * voiced frames for the blob span.
 */
export function extractBlobPitchContour(
  buf: AudioBuffer,
  blob: PitchBlob,
  maxPoints = CONTOUR_MAX_POINTS,
): number[] | null {
  if (blob.unpitched || !buf || buf.length < 256) return null;
  const sr = buf.sampleRate > 8000 ? buf.sampleRate : 48000;
  const startSample = Math.max(0, Math.floor(blob.startSec * sr));
  const endSample = Math.min(buf.length, Math.ceil(blob.endSec * sr));
  const spanSamples = endSample - startSample;
  if (spanSamples < 256) return null;

  const ch0 = buf.getChannelData(0);
  const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : null;

  const centerMidi = clamp(blob.origMidi || blob.targetMidi || 60, MIDI_MIN, MIDI_MAX);
  const minHz = midiToHz(clamp(centerMidi - 7, MIDI_MIN - 6, MIDI_MAX));
  const maxHz = midiToHz(clamp(centerMidi + 7, MIDI_MIN, MIDI_MAX + 6));
  const minTau = Math.max(8, Math.floor(sr / maxHz));
  const maxTau = Math.min(Math.floor(sr / minHz), Math.floor(spanSamples / 2) - 2);
  if (maxTau <= minTau + 2) return null;

  const winLen = Math.min(Math.max(maxTau, 256), Math.floor(spanSamples / 2));
  const pointCount = Math.max(6, Math.min(maxPoints, Math.round((blob.endSec - blob.startSec) * 60)));
  const usableSpan = Math.max(1, spanSamples - (winLen + maxTau));
  const diffs = new Float32Array(maxTau + 1);
  const cmnd = new Float32Array(maxTau + 1);
  const raw: Array<number | null> = new Array(pointCount).fill(null);
  let voicedCount = 0;

  for (let p = 0; p < pointCount; p++) {
    const tNorm = pointCount > 1 ? p / (pointCount - 1) : 0.5;
    const base = startSample + Math.floor(tNorm * usableSpan);

    let energy = 0;
    for (let j = 0; j < winLen; j++) {
      const idx = base + j;
      const s = ch1 ? 0.5 * (ch0[idx] + ch1[idx]) : ch0[idx];
      energy += s * s;
    }
    if (Math.sqrt(energy / winLen) < 1e-4) continue;

    diffs[0] = 0;
    cmnd[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= maxTau; tau++) {
      let acc = 0;
      for (let j = 0; j < winLen; j++) {
        const i0 = base + j;
        const i1 = i0 + tau;
        const a = ch1 ? 0.5 * (ch0[i0] + ch1[i0]) : ch0[i0];
        const b = ch1 ? 0.5 * (ch0[i1] + ch1[i1]) : ch0[i1];
        const d = a - b;
        acc += d * d;
      }
      diffs[tau] = acc;
      runningSum += acc;
      cmnd[tau] = runningSum > 1e-12 ? (acc * tau) / runningSum : 1;
    }

    let bestTau = -1;
    let bestVal = 1;
    for (let tau = minTau; tau <= maxTau; tau++) {
      const v = cmnd[tau];
      if (v < bestVal) {
        bestVal = v;
        bestTau = tau;
      }
      if (v < 0.15 && tau + 1 <= maxTau && cmnd[tau + 1] >= v) {
        bestTau = tau;
        bestVal = v;
        break;
      }
    }
    if (bestTau < minTau || bestVal > 0.35) continue;

    let refinedTau = bestTau;
    if (bestTau > minTau && bestTau < maxTau) {
      const s0 = cmnd[bestTau - 1];
      const s1 = cmnd[bestTau];
      const s2 = cmnd[bestTau + 1];
      const denom = s0 - 2 * s1 + s2;
      if (Math.abs(denom) > 1e-9) {
        refinedTau = bestTau + clamp(0.5 * (s0 - s2) / denom, -0.5, 0.5);
      }
    }

    const hz = sr / refinedTau;
    const midi = hzToMidi(hz);
    if (Number.isFinite(midi)) {
      raw[p] = clamp(midi - blob.origMidi, -6, 6);
      voicedCount++;
    }
  }

  if (voicedCount < 2) return null;

  // Linearly interpolate unvoiced gap frames from nearest valid voiced neighbors
  const filled = new Array<number>(pointCount);
  let lastValidIdx = -1;
  for (let i = 0; i < pointCount; i++) {
    if (raw[i] !== null) {
      const val = raw[i] as number;
      if (lastValidIdx === -1) {
        for (let k = 0; k <= i; k++) filled[k] = val;
      } else {
        const startVal = raw[lastValidIdx] as number;
        const span = i - lastValidIdx;
        for (let k = lastValidIdx + 1; k <= i; k++) {
          const frac = (k - lastValidIdx) / span;
          filled[k] = startVal + (val - startVal) * frac;
        }
      }
      lastValidIdx = i;
    }
  }
  if (lastValidIdx >= 0 && lastValidIdx < pointCount - 1) {
    const tailVal = raw[lastValidIdx] as number;
    for (let k = lastValidIdx + 1; k < pointCount; k++) filled[k] = tailVal;
  }
  return filled;
}

export interface BlobPitchPoint {
  tNorm: number;
  midi: number;
  vibBandSt: number;
}

/**
 * Computes the real pitch contour points for a voiced `PitchBlob` matching
 * `pitch.rs` (`target_dev = d_st * clamp(drift_a, 0, 2) + v_st * clamp(vib_s, 0, 2)`).
 * When an analyzed f0 contour (`rawDevSt`) is available from the clip buffer,
 * separates slow drift (`d_st`) via zero-phase EMA from fast vibrato residual (`v_st`).
 * When audio is not yet resident, computes the geometric transition curve from
 * `origMidi -> targetMidi` and adjacent voiced notes without synthetic sine decoration.
 */
export function computeBlobPitchCurve(
  blob: PitchBlob,
  prevVoiced: PitchBlob | null,
  nextVoiced: PitchBlob | null,
  rawDevSt?: readonly number[] | null,
): BlobPitchPoint[] {
  const driftAmt = clamp(blob.driftAmt ?? 1, 0, 2);
  const vibScale = clamp(blob.vibScale ?? 1, 0, 2);

  if (rawDevSt && rawDevSt.length >= 2) {
    const n = rawDevSt.length;
    // Zero-phase forward-backward EMA to separate slow pitch drift from fast vibrato
    const alpha = 0.22;
    const fwd = new Float32Array(n);
    fwd[0] = rawDevSt[0];
    for (let i = 1; i < n; i++) {
      fwd[i] = fwd[i - 1] + alpha * (rawDevSt[i] - fwd[i - 1]);
    }
    const drift = new Float32Array(n);
    drift[n - 1] = fwd[n - 1];
    for (let i = n - 2; i >= 0; i--) {
      drift[i] = drift[i + 1] + alpha * (fwd[i] - drift[i + 1]);
    }
    const pts: BlobPitchPoint[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const dSt = drift[i];
      const vSt = rawDevSt[i] - dSt;
      pts[i] = {
        tNorm: n > 1 ? i / (n - 1) : 0.5,
        midi: blob.targetMidi + dSt * driftAmt + vSt * vibScale,
        vibBandSt: 0,
      };
    }
    return pts;
  }

  // Deterministic geometric contour from origMidi -> targetMidi + adjacent voiced transitions
  const entryDelta =
    prevVoiced && blob.startSec - prevVoiced.endSec <= 0.35
      ? clamp((prevVoiced.origMidi - blob.origMidi) * 0.28, -2.5, 2.5)
      : clamp((blob.origMidi - blob.targetMidi) * 0.25, -1.5, 1.5);
  const exitDelta =
    nextVoiced && nextVoiced.startSec - blob.endSec <= 0.35
      ? clamp((nextVoiced.origMidi - blob.origMidi) * 0.28, -2.5, 2.5)
      : clamp((blob.targetMidi - blob.origMidi) * 0.25, -1.5, 1.5);
  const steps = 16;
  const pts: BlobPitchPoint[] = new Array(steps + 1);
  for (let i = 0; i <= steps; i++) {
    const tNorm = i / steps;
    const oneMinus = 1 - tNorm;
    const dSt = entryDelta * oneMinus * oneMinus * oneMinus + exitDelta * tNorm * tNorm * tNorm;
    const bodyEnv = 4 * tNorm * oneMinus;
    pts[i] = {
      tNorm,
      midi: blob.targetMidi + dSt * driftAmt,
      vibBandSt: 0.16 * vibScale * bodyEnv,
    };
  }
  return pts;
}

export async function applyVocalBlobsTake(
  trackId: string,
  clip: DAWClip,
  blobs: readonly PitchBlob[],
  devId: string,
): Promise<{ clipId: string; url: string; opfsKey?: string; buffer: AudioBuffer; duration: number }> {
  const state = useDawStore.getState();
  const liveTrack = state.tracks.find((t) => t.id === trackId);
  if (!liveTrack) {
    throw new Error('Track not found');
  }

  const existingPitch = (liveTrack.devices ?? []).find((d) => d.id === devId || d.kind === 'pitch');
  const pitchForRender = existingPitch
    ? {
        ...existingPitch,
        enabled: true,
        bypassed: false,
        params: { ...existingPitch.params, blobMode: 1 },
      }
    : {
        ...createDefaultDevice('pitch'),
        id: devId,
        enabled: true,
        bypassed: false,
        params: { ...createDefaultDevice('pitch').params, blobMode: 1 },
      };

  const clipStart = Math.max(0, clip.startTime || 0);
  const clipDur = Math.max(0.05, clip.duration || clip.buffer?.duration || 1);
  const clipEnd = clipStart + clipDur;

  const stateOverride: SessionState = {
    tracks: state.tracks.map((t) => {
      if (t.id === 'master') {
        return {
          ...t,
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          mixer: { volume: 1, pan: 0, muted: false, solo: false },
          devices: [],
          bus: createDefaultBus(),
        };
      }
      if (t.id !== trackId) return t;
      return {
        ...t,
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1, pan: 0, muted: false, solo: false },
        bus: createDefaultBus(),
        devices: [pitchForRender],
        pitchBlobs: structuredClone(blobs as PitchBlob[]),
        clips: [
          {
            ...clip,
            pitchBlobs: structuredClone(blobs as PitchBlob[]),
          },
        ],
      };
    }),
    takes: state.takes,
    duration: Math.max(state.duration || 0, clipEnd),
    bpm: state.bpm,
    timeSignature: state.timeSignature,
    originals: [],
    sectionEdits: [],
    selectedTrackId: trackId,
    automationLanes: [],
    modRoutes: [],
    auxReturns: createDefaultAuxReturns(),
    auxBuses: {},
    abCompareOriginal: false,
    metronomeEnabled: false,
    dimSolo: false,
    monoMaster: false,
  };

  const pcm = await dawEngine.renderPcm([trackId], clipEnd, clipStart, {
    dry: false,
    stateOverride,
  });
  const buf = createAudioBufferFromChannels(pcm.channels, pcm.sampleRate);
  const takeClipId = `${clip.id}-tuned-${Date.now().toString(36)}`;
  const applied = await dawEngine.applyAudioBufferToClip(trackId, takeClipId, buf, clipStart);

  let opfsKey: string | undefined;
  if (typeof applied.wavBlob?.arrayBuffer === 'function') {
    const candidateKey = `blobs:${trackId}:${takeClipId}`;
    try {
      const ab = await applied.wavBlob.arrayBuffer();
      await opfsStore.put(candidateKey, ab, 'audio/wav');
      opfsKey = candidateKey;
    } catch (err) {
      console.warn('[Blobs] failed to persist tuned vocal take to OPFS:', err);
    }
  }

  const newClip: DAWClip = {
    ...clip,
    id: takeClipId,
    url: applied.url,
    ...(opfsKey ? { opfsKey } : {}),
    buffer: buf,
    offset: 0,
    duration: applied.duration,
    pitchBlobs: undefined,
  };

  state.pushHistory();
  useDawStore.setState((s) => ({
    tracks: s.tracks.map((t) => {
      if (t.id !== trackId) return t;
      return {
        ...t,
        pitchBlobs: undefined,
        clips: t.clips.map((c) => (c.id === clip.id ? newClip : c)),
        devices: (t.devices ?? []).map((d) =>
          d.id === devId || d.kind === 'pitch'
            ? { ...d, params: { ...d.params, blobMode: 0 } }
            : d,
        ),
      };
    }),
  }));

  await dawEngine.setPitchBlobs(trackId, devId, []);
  const updatedTrack = useDawStore.getState().tracks.find((t) => t.id === trackId);
  if (updatedTrack) {
    dawEngine.updateTrackDevices(trackId, updatedTrack.devices ?? []);
    dawEngine.syncTrackClips(updatedTrack);
  }
  clearWavePyramids();
  clearSpectrograms();

  return {
    clipId: takeClipId,
    url: applied.url,
    ...(opfsKey ? { opfsKey } : {}),
    buffer: buf,
    duration: applied.duration,
  };
}

export interface BlobsProps {
  track?: DAWTrack | null;
  mobile?: boolean;
}

export const Blobs: React.FC<BlobsProps> = ({ track, mobile = false }) => {
  const tracks = useDawStore((s) => s.tracks);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const setClipPitchBlobs = useDawStore((s) => s.setClipPitchBlobs);
  const setClipWarpMarkers = useDawStore((s) => s.setClipWarpMarkers);

  const [isModalOpen, setIsModalOpen] = useState(false);
  useModalTabSwitch('vocal', setIsModalOpen);

  const audioTracks = useMemo(
    () => tracks.filter((t) => t.id !== 'master' && t.clips.length > 0),
    [tracks],
  );

  const defaultVocalTrack = useMemo(() => {
    if (track && track.id !== 'master' && track.clips.length > 0) return track;
    const vocalNamed = audioTracks.find((t) =>
      `${t.name} ${t.stemType ?? ''} ${t.layerName ?? ''}`.toLowerCase().includes('vocal'),
    );
    return vocalNamed ?? audioTracks[0] ?? track ?? null;
  }, [track, audioTracks]);

  const [activeTrackId, setActiveTrackId] = useState<string>(defaultVocalTrack?.id ?? '');
  const [activeTool, setActiveTool] = useState<BlobTool>('pitch');
  const [blobs, setBlobs] = useState<PitchBlob[]>([]);
  const [selectedBlobId, setSelectedBlobId] = useState<number | null>(null);
  const [scaleRoot, setScaleRoot] = useState<number>(0);
  const [scaleId, setScaleId] = useState<Scale>('chromatic');
  const [analyzing, setAnalyzing] = useState<boolean>(false);
  const [applying, setApplying] = useState<boolean>(false);
  const [statusMsg, setStatusMsg] = useState<string>('');

  // Bottom Vocal Stack Alignment state
  const [alignTargetTrackId, setAlignTargetTrackId] = useState<string>('');
  const [alignTightness, setAlignTightness] = useState<number>(0.85);
  const [aligning, setAligning] = useState<boolean>(false);
  const [alignPinCount, setAlignPinCount] = useState<number | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasCssSize, setCanvasCssSize] = useState<{ w: number; h: number }>({ w: 760, h: 220 });
  const autoAnalyzedKeyRef = useRef<string | null>(null);
  const dragRef = useRef<{
    blobId: number;
    startY: number;
    orig: PitchBlob;
  } | null>(null);

  const activeTrack = useMemo(
    () =>
      tracks.find((t) => t.id === activeTrackId) ??
      defaultVocalTrack ??
      null,
    [tracks, activeTrackId, defaultVocalTrack],
  );

  useEffect(() => {
    if (!activeTrackId && defaultVocalTrack?.id) {
      setActiveTrackId(defaultVocalTrack.id);
    }
  }, [activeTrackId, defaultVocalTrack]);

  const activeClip = activeTrack?.clips[0] ?? null;

  // Cache real YIN f0 pitch contours per blob whenever the clip PCM buffer or blob boundaries change
  const blobContourKey = useMemo(
    () =>
      blobs
        .map((b) => `${b.id}:${b.startSec.toFixed(3)}:${b.endSec.toFixed(3)}:${b.origMidi.toFixed(2)}:${b.unpitched ? 1 : 0}`)
        .join('|'),
    [blobs],
  );
  const residentClipBuffer = useMemo(
    () =>
      activeTrack && activeClip
        ? activeClip.buffer ?? dawEngine.getClipAudioBuffer(activeTrack.id, activeClip.id) ?? null
        : null,
    [activeTrack, activeClip],
  );
  const blobContours = useMemo(() => {
    const map = new Map<number, number[]>();
    if (!residentClipBuffer || blobs.length === 0) return map;
    for (const blob of blobs) {
      if (blob.unpitched) continue;
      const contour = extractBlobPitchContour(residentClipBuffer, blob);
      if (contour) map.set(blob.id, contour);
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [residentClipBuffer, blobContourKey]);

  // Hydrate persisted clip pitch blobs when track/clip changes
  useEffect(() => {
    const persisted = activeClip?.pitchBlobs;
    if (Array.isArray(persisted) && persisted.length > 0) {
      setBlobs(persisted);
      setSelectedBlobId(persisted[0]?.id ?? null);
    } else {
      setBlobs([]);
      setSelectedBlobId(null);
    }
  }, [activeTrack?.id, activeClip?.id, activeClip?.pitchBlobs]);

  const stackCandidates = useMemo(
    () => audioTracks.filter((t) => t.id !== activeTrack?.id),
    [audioTracks, activeTrack],
  );

  // Prefer secondary vocal/double tracks; never auto-default to Synth/Drums/Bass
  const defaultDoubleCandidate = useMemo(
    () =>
      stackCandidates.find((t) => {
        const lower = `${t.name} ${t.stemType ?? ''} ${t.layerName ?? ''}`.toLowerCase();
        return lower.includes('vocal') || lower.includes('double') || lower.includes('harmony') || lower.includes('bgv');
      }) ?? null,
    [stackCandidates],
  );

  const alignTargetTrack = useMemo(
    () =>
      (alignTargetTrackId ? stackCandidates.find((t) => t.id === alignTargetTrackId) : null) ??
      defaultDoubleCandidate ??
      null,
    [stackCandidates, alignTargetTrackId, defaultDoubleCandidate],
  );

  const ensurePitchDevice = useCallback(
    (targetTrackId: string): string => {
      const latest = useDawStore.getState().tracks.find((t) => t.id === targetTrackId);
      const existing = (latest?.devices ?? []).find((d) => d.kind === 'pitch');
      if (existing) {
        updateTrackDevice(targetTrackId, existing.id, { params: { blobMode: 1 } });
        return existing.id;
      }
      const created = addTrackDevice(targetTrackId, 'pitch');
      if (created) {
        updateTrackDevice(targetTrackId, created.id, { params: { blobMode: 1 } });
        return created.id;
      }
      return `pitch-${targetTrackId}`;
    },
    [addTrackDevice, updateTrackDevice],
  );

  const syncBlobsToEngine = useCallback(
    (nextBlobs: PitchBlob[]) => {
      if (!activeTrack) return;
      if (activeClip) {
        setClipPitchBlobs(activeTrack.id, activeClip.id, nextBlobs);
      }
      const devId = ensurePitchDevice(activeTrack.id);
      void dawEngine
        .setPitchBlobs(activeTrack.id, devId, nextBlobs)
        .catch((err) => console.warn('[Blobs] setPitchBlobs failed:', err));
    },
    [activeTrack, activeClip, setClipPitchBlobs, ensurePitchDevice],
  );

  const handleAnalyze = useCallback(async () => {
    if (!activeTrack || !activeClip) {
      setStatusMsg('Select a track with a vocal audio clip to analyze.');
      return;
    }
    setAnalyzing(true);
    setStatusMsg('Analyzing pitch contour...');
    const clipKey = `${activeTrack.id}:${activeClip.id}`;
    try {
      const buf = activeClip.buffer ?? dawEngine.getClipAudioBuffer(activeTrack.id, activeClip.id);
      if (buf) {
        dspHost.uploadClip(clipKey, activeClip.url || clipKey, buf);
      }
      const analyzed = await dawEngine.analyzePitchBlobs(clipKey);
      setBlobs(analyzed);
      setSelectedBlobId(analyzed[0]?.id ?? null);
      if (analyzed.length > 0) {
        syncBlobsToEngine(analyzed);
        setStatusMsg(`${analyzed.length} vocal notes detected`);
      } else {
        setStatusMsg('No pitched notes detected — load vocal audio first.');
      }
    } catch (err) {
      console.warn('[Blobs] analyze failed:', err);
      setStatusMsg('Analysis failed — check audio clip availability.');
    } finally {
      setAnalyzing(false);
    }
  }, [activeClip, activeTrack, syncBlobsToEngine]);

  const handleResynth = useCallback(async () => {
    if (!activeTrack || !activeClip || blobs.length === 0) return;
    setApplying(true);
    setStatusMsg('Applying tuned vocal edits...');
    try {
      const devId = ensurePitchDevice(activeTrack.id);
      const res = await applyVocalBlobsTake(activeTrack.id, activeClip, blobs, devId);
      autoAnalyzedKeyRef.current = `${activeTrack.id}:${res.clipId}`;
      setBlobs([]);
      setSelectedBlobId(null);
      setStatusMsg('Tuned vocal applied as new take');
    } catch (err) {
      console.warn('[Blobs] resynth failed:', err);
      setStatusMsg('Apply failed');
    } finally {
      setApplying(false);
    }
  }, [activeClip, activeTrack, blobs, ensurePitchDevice]);

  const handleSnapAllToScale = useCallback(() => {
    if (blobs.length === 0) return;
    const next = blobs.map((b) =>
      b.unpitched
        ? b
        : {
            ...b,
            targetMidi: snapMidiToScale(Math.round(b.targetMidi), scaleRoot, scaleId),
          },
    );
    setBlobs(next);
    syncBlobsToEngine(next);
    setStatusMsg(`Snapped voiced notes to ${ROOT_NAMES[scaleRoot]} ${scaleId}`);
  }, [blobs, scaleId, scaleRoot, syncBlobsToEngine]);

  // Auto-analyze once on modal open when an audio buffer is already resident and no blobs are persisted
  useEffect(() => {
    if (!isModalOpen || !activeTrack || !activeClip || analyzing || blobs.length > 0) return;
    const clipKey = `${activeTrack.id}:${activeClip.id}`;
    if (autoAnalyzedKeyRef.current === clipKey) return;
    const buf = activeClip.buffer ?? dawEngine.getClipAudioBuffer(activeTrack.id, activeClip.id);
    if (!buf) return;
    autoAnalyzedKeyRef.current = clipKey;
    void handleAnalyze();
  }, [isModalOpen, activeTrack, activeClip, analyzing, blobs.length, handleAnalyze]);

  const handleResetBlobs = useCallback(() => {
    if (blobs.length === 0) return;
    const next = blobs.map((b) => ({
      ...b,
      targetMidi: b.origMidi,
      driftAmt: 1.0,
      vibScale: 1,
      formantSt: 0,
      gainDb: 0,
    }));
    setBlobs(next);
    syncBlobsToEngine(next);
    setStatusMsg('Reset all note edits to original take');
  }, [blobs, syncBlobsToEngine]);

  const handleAlignStack = useCallback(async () => {
    if (!activeTrack || !activeClip || !alignTargetTrack || !alignTargetTrack.clips[0]) {
      setStatusMsg('Pick a lead track and a second vocal double to align.');
      return;
    }
    const targetClip = alignTargetTrack.clips[0];
    const refKey = `${activeTrack.id}:${activeClip.id}`;
    const tgtKey = `${alignTargetTrack.id}:${targetClip.id}`;
    setAligning(true);
    setStatusMsg(`Aligning ${alignTargetTrack.name} to ${activeTrack.name}...`);
    try {
      const refBuf = activeClip.buffer ?? dawEngine.getClipAudioBuffer(activeTrack.id, activeClip.id);
      if (refBuf) dspHost.uploadClip(refKey, activeClip.url || refKey, refBuf);
      const tgtBuf = targetClip.buffer ?? dawEngine.getClipAudioBuffer(alignTargetTrack.id, targetClip.id);
      if (tgtBuf) dspHost.uploadClip(tgtKey, targetClip.url || tgtKey, tgtBuf);

      const pins = await dawEngine.alignVocalDtw(refKey, tgtKey, {
        tightness: alignTightness,
        applyTrackId: alignTargetTrack.id,
        applyClipId: targetClip.id,
      });
      if (pins.length > 0) {
        const nextMarkers = pins.map((pin, idx) => ({
          id: `dtw-${idx}`,
          sourceSec: pin.sourceSec,
          timelineSec: pin.targetSec,
        }));
        const alignMode = targetClip.warpMode ?? 'solo';
        setClipWarpMarkers(alignTargetTrack.id, targetClip.id, nextMarkers);
        useDawStore.getState().setClipWarpMode(alignTargetTrack.id, targetClip.id, alignMode);
      }
      dawEngine.applyVocalAlign(alignTargetTrack.id, targetClip.id);
      setAlignPinCount(pins.length);
      setStatusMsg(
        `Aligned ${alignTargetTrack.name} (${pins.length} timing anchors at ${Math.round(alignTightness * 100)}%)`,
      );
    } catch (err) {
      console.warn('[Blobs] stack alignment failed:', err);
      setStatusMsg('Vocal alignment failed');
    } finally {
      setAligning(false);
    }
  }, [activeClip, activeTrack, alignTargetTrack, alignTightness, setClipWarpMarkers]);

  const totalSec = useMemo(() => {
    const maxBlobEnd = blobs.reduce((acc, b) => Math.max(acc, b.endSec), 0);
    return Math.max(4, activeClip?.duration ?? 8, maxBlobEnd + 0.5);
  }, [activeClip?.duration, blobs]);

  const timeToX = useCallback(
    (t: number, width: number) => PITCH_COL_W + (t / totalSec) * Math.max(1, width - PITCH_COL_W - 8),
    [totalSec],
  );

  const midiToY = useCallback((midi: number, height: number) => {
    const norm = (midi - MIDI_MIN) / (MIDI_MAX - MIDI_MIN);
    return height - 16 - norm * Math.max(1, height - 32);
  }, []);

  // Guarded ResizeObserver + DPR-aware responsive backing size (safe in jsdom/Vitest!)
  useEffect(() => {
    if (!isModalOpen) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const updateSize = () => {
      const w = Math.max(240, Math.round(canvas.clientWidth || 760));
      const h = Math.max(150, Math.round(canvas.clientHeight || 220));
      setCanvasCssSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    updateSize();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize);
      ro.observe(canvas);
      return () => ro.disconnect();
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', updateSize);
      return () => window.removeEventListener('resize', updateSize);
    }
    return undefined;
  }, [isModalOpen]);

  const drawCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const pal = readPluginPalette();
    const primary = pal.primary;
    const accent = pal.accent;
    const amber = pal.amber;
    const inkDim = pal.inkDim;

    const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
    const w = canvasCssSize.w;
    const h = canvasCssSize.h;
    const backingW = Math.round(w * dpr);
    const backingH = Math.round(h * dpr);
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.surface0;
    ctx.fillRect(0, 0, w, h);

    // Horizontal semitone grid + left pitch ruler
    ctx.font = '10px monospace';
    ctx.textBaseline = 'middle';
    for (let m = MIDI_MIN; m <= MIDI_MAX; m++) {
      const y = midiToY(m, h);
      const pc = ((m % 12) + 12) % 12;
      const isOctaveC = pc === 0;
      ctx.strokeStyle = isOctaveC ? pal.borderHi : pal.border;
      ctx.lineWidth = isOctaveC ? 1 : 0.6;
      ctx.beginPath();
      ctx.moveTo(PITCH_COL_W, y);
      ctx.lineTo(w, y);
      ctx.stroke();

      if (isOctaveC || pc === 5) {
        ctx.fillStyle = isOctaveC ? pal.ink : inkDim;
        ctx.fillText(midiToPitch(m), 6, y);
      }
    }

    // Vertical time ticks
    const secStep = totalSec <= 8 ? 1 : totalSec <= 20 ? 2 : 4;
    for (let s = 0; s <= totalSec; s += secStep) {
      const x = timeToX(s, w);
      ctx.strokeStyle = pal.border;
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    // Pitch blobs
    const voicedBlobs = blobs.filter((b) => !b.unpitched);
    for (const blob of blobs) {
      const x0 = timeToX(blob.startSec, w);
      const x1 = Math.max(x0 + 10, timeToX(blob.endSec, w));
      const bw = x1 - x0;
      const cy = midiToY(blob.targetMidi, h);
      const gainScale = clamp(1 + blob.gainDb / 24, 0.55, 1.5);
      const bh = Math.round(16 * gainScale);
      const y0 = cy - bh / 2;
      const isSel = blob.id === selectedBlobId;

      ctx.save();
      ctx.beginPath();
      ctx.roundRect(x0, y0, bw, bh, 5);
      if (blob.unpitched) {
        ctx.fillStyle = colorAlpha(amber, isSel ? 0.34 : 0.2);
        ctx.fill();
        ctx.clip();
        // Diagonal hatch for locked unpitched sibilant blobs
        ctx.strokeStyle = colorAlpha(amber, 0.75);
        ctx.lineWidth = 1.2;
        for (let hx = x0 - bh; hx < x1 + bh; hx += 6) {
          ctx.beginPath();
          ctx.moveTo(hx, y0 + bh);
          ctx.lineTo(hx + bh, y0);
          ctx.stroke();
        }
      } else {
        ctx.fillStyle = colorAlpha(isSel ? accent : primary, isSel ? 0.36 : 0.24);
        ctx.fill();
      }
      ctx.restore();

      // Blob border
      ctx.strokeStyle = blob.unpitched ? amber : isSel ? accent : primary;
      ctx.lineWidth = isSel ? 1.8 : 1.1;
      ctx.beginPath();
      ctx.roundRect(x0, y0, bw, bh, 5);
      ctx.stroke();

      // Real analyzed pitch contour + origMidi reference + drift/vibrato deformation
      if (!blob.unpitched) {
        if (Math.abs(blob.targetMidi - blob.origMidi) > 0.05) {
          const origY = midiToY(blob.origMidi, h);
          ctx.save();
          ctx.strokeStyle = colorAlpha(inkDim, 0.55);
          ctx.lineWidth = 0.9;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(x0, origY);
          ctx.lineTo(x1, origY);
          ctx.stroke();
          ctx.restore();
        }

        const voicedIdx = voicedBlobs.findIndex((vb) => vb.id === blob.id);
        const prevVoiced = voicedIdx > 0 ? voicedBlobs[voicedIdx - 1] : null;
        const nextVoiced =
          voicedIdx >= 0 && voicedIdx + 1 < voicedBlobs.length ? voicedBlobs[voicedIdx + 1] : null;
        const curve = computeBlobPitchCurve(
          blob,
          prevVoiced,
          nextVoiced,
          blobContours.get(blob.id) ?? null,
        );

        // When no resident audio contour is available, draw vibrato-depth envelope ribbon
        if (curve.length >= 2 && curve.some((pt) => pt.vibBandSt > 0.01)) {
          ctx.save();
          ctx.fillStyle = colorAlpha(isSel ? accent : primary, 0.18);
          ctx.beginPath();
          for (let i = 0; i < curve.length; i++) {
            const pt = curve[i];
            const px = x0 + pt.tNorm * bw;
            const py = midiToY(pt.midi + pt.vibBandSt, h);
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          for (let i = curve.length - 1; i >= 0; i--) {
            const pt = curve[i];
            const px = x0 + pt.tNorm * bw;
            const py = midiToY(pt.midi - pt.vibBandSt, h);
            ctx.lineTo(px, py);
          }
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }

        ctx.strokeStyle = isSel ? pal.ink : primary;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        for (let i = 0; i < curve.length; i++) {
          const pt = curve[i];
          const px = x0 + pt.tNorm * bw;
          const py = midiToY(pt.midi, h);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
    }

    if (blobs.length === 0) {
      ctx.fillStyle = inkDim;
      ctx.font = '12px monospace';
      ctx.fillText('Click ANALYZE to detect vocal pitch notes and sibilants.', PITCH_COL_W + 14, h / 2);
    }
    ctx.restore();
  }, [blobContours, blobs, canvasCssSize.h, canvasCssSize.w, midiToY, selectedBlobId, timeToX, totalSec]);

  useEffect(() => {
    if (!isModalOpen) return;
    drawCanvas();
  }, [drawCanvas, isModalOpen]);

  const hitTestBlob = useCallback(
    (clientX: number, clientY: number): { blob: PitchBlob; timeSec: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, rect.width || canvasCssSize.w);
      const h = Math.max(1, rect.height || canvasCssSize.h);
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      const timeSec = ((x - PITCH_COL_W) / Math.max(1, w - PITCH_COL_W - 8)) * totalSec;

      for (let i = blobs.length - 1; i >= 0; i--) {
        const b = blobs[i];
        const x0 = timeToX(b.startSec, w);
        const x1 = Math.max(x0 + 10, timeToX(b.endSec, w));
        const cy = midiToY(b.targetMidi, h);
        if (x >= x0 - 4 && x <= x1 + 4 && Math.abs(y - cy) <= 14) {
          return { blob: b, timeSec };
        }
      }
      return null;
    },
    [blobs, canvasCssSize.h, canvasCssSize.w, midiToY, timeToX, totalSec],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const hit = hitTestBlob(e.clientX, e.clientY);
      if (!hit) {
        setSelectedBlobId(null);
        return;
      }
      const { blob, timeSec } = hit;
      setSelectedBlobId(blob.id);

      if (activeTool === 'split') {
        const span = blob.endSec - blob.startSec;
        const splitAt = clamp(timeSec, blob.startSec + 0.04, blob.endSec - 0.04);
        if (span >= 0.12 && splitAt > blob.startSec + 0.03 && splitAt < blob.endSec - 0.03) {
          const nextId = Math.max(0, ...blobs.map((b) => b.id)) + 1;
          const leftBlob: PitchBlob = { ...blob, endSec: Number(splitAt.toFixed(3)) };
          const rightBlob: PitchBlob = {
            ...blob,
            id: nextId,
            startSec: Number(splitAt.toFixed(3)),
            unpitched: true,
          };
          const next = blobs.flatMap((b) => (b.id === blob.id ? [leftBlob, rightBlob] : [b]));
          setBlobs(next);
          syncBlobsToEngine(next);
          setStatusMsg('Split sibilant segment (locked from pitch drag)');
        } else {
          const next = blobs.map((b) =>
            b.id === blob.id ? { ...b, unpitched: !b.unpitched } : b,
          );
          setBlobs(next);
          syncBlobsToEngine(next);
          setStatusMsg(blob.unpitched ? 'Unlocked blob as pitched note' : 'Marked blob as locked sibilant');
        }
        return;
      }

      if (activeTool === 'pitch' && blob.unpitched) {
        setStatusMsg('Sibilant locked — switch to Gain or Formant to edit');
        return;
      }

      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        blobId: blob.id,
        startY: e.clientY,
        orig: { ...blob },
      };
    },
    [activeTool, blobs, hitTestBlob, syncBlobsToEngine],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dy = drag.startY - e.clientY;
      setBlobs((prev) =>
        prev.map((b) => {
          if (b.id !== drag.blobId) return b;
          if (activeTool === 'pitch') {
            if (b.unpitched) return b;
            const rawMidi = clamp(drag.orig.targetMidi + dy / 10, MIDI_MIN, MIDI_MAX);
            const nextMidi =
              scaleId === 'chromatic'
                ? Number(rawMidi.toFixed(2))
                : snapMidiToScale(Math.round(rawMidi), scaleRoot, scaleId);
            return { ...b, targetMidi: nextMidi };
          }
          if (activeTool === 'drift') {
            return { ...b, driftAmt: Number(clamp(drag.orig.driftAmt + dy / 80, 0, 2).toFixed(2)) };
          }
          if (activeTool === 'vibrato') {
            return { ...b, vibScale: Number(clamp(drag.orig.vibScale + dy / 60, 0, 2).toFixed(2)) };
          }
          if (activeTool === 'formant') {
            return { ...b, formantSt: Number(clamp(drag.orig.formantSt + dy / 12, -12, 12).toFixed(1)) };
          }
          if (activeTool === 'gain') {
            return { ...b, gainDb: Number(clamp(drag.orig.gainDb + dy / 8, -18, 12).toFixed(1)) };
          }
          return b;
        }),
      );
    },
    [activeTool, scaleId, scaleRoot],
  );

  const handlePointerUp = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    syncBlobsToEngine(blobs);
  }, [blobs, syncBlobsToEngine]);

  const selectedBlob = useMemo(
    () => blobs.find((b) => b.id === selectedBlobId) ?? null,
    [blobs, selectedBlobId],
  );

  return (
    <div className="wb-inst-item">
      {blobs.length === 0 ? (
        <EmptyInstrumentCard
          classPrefix="vocal"
          icon={<Mic2 size={16} />}
          title="Vocal Pitch"
          description="Edit vocal notes, vibrato, formant, sibilants, and stack timing."
          fullLabel="OPEN VOCAL"
          shortLabel="OPEN"
          guideId="vocal-blobs"
          onCreate={() => setIsModalOpen(true)}
        />
      ) : (
        <ActiveInstrumentRow
          classPrefix="vocal"
          icon={<Mic2 size={16} />}
          title={activeTrack?.name ? `Vocal · ${activeTrack.name}` : 'Vocal Pitch'}
          summary={`${blobs.length} notes · ${blobs.filter((b) => b.unpitched).length} sibilants`}
          ctaFull="OPEN VOCAL"
          ctaShort="OPEN"
          onOpen={() => setIsModalOpen(true)}
        />
      )}

      {isModalOpen && (
        <Modal
          isOpen={isModalOpen}
          onClose={() => setIsModalOpen(false)}
          title="VOCAL PITCH & STACK EDITOR"
          headerMeta={
            <div className="wb-pill-strip">
              <InstrumentInstanceSwitcher activeTrackId={activeTrack?.id} compact={mobile} />
              <button
                type="button"
                className="wb-btn-xs is-cyan"
                disabled={analyzing || !activeClip}
                onClick={() => void handleAnalyze()}
              >
                <RefreshCw size={10} aria-hidden="true" />
                <span>{analyzing ? 'ANALYZING...' : 'ANALYZE'}</span>
              </button>
              <button
                type="button"
                className="wb-btn-xs is-green"
                disabled={applying || blobs.length === 0}
                onClick={() => void handleResynth()}
              >
                <Sparkles size={10} aria-hidden="true" />
                <span>{applying ? 'APPLYING...' : 'APPLY'}</span>
              </button>
            </div>
          }
          size="lg"
        >
          <div className="daw-instrument-modal-body wb-blobs-wrap">
            <InstrumentModalTabs active="vocal" />

            {/* Tool Bar: All 6 Vocal Tools + Scale Snap */}
            <div className="wb-blobs-bar" role="toolbar" aria-label="Vocal pitch tools">
              {BLOB_TOOLS.map((tool) => (
                <Tooltip key={tool.id} title={tool.label} description={tool.desc}>
                  <button
                    type="button"
                    className={`wb-preset-pill ${activeTool === tool.id ? 'active' : ''}`}
                    aria-pressed={activeTool === tool.id}
                    onClick={() => setActiveTool(tool.id)}
                  >
                    {tool.label}
                  </button>
                </Tooltip>
              ))}

              <select
                className="wb-mini-select"
                aria-label="Vocal track"
                value={activeTrack?.id ?? ''}
                onChange={(e) => setActiveTrackId(e.target.value)}
              >
                {audioTracks.length === 0 ? (
                  <option value="">No audio tracks</option>
                ) : (
                  audioTracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))
                )}
              </select>

              <select
                className="wb-mini-select"
                aria-label="Scale root"
                value={scaleRoot}
                onChange={(e) => setScaleRoot(Number(e.target.value))}
              >
                {ROOT_NAMES.map((r, idx) => (
                  <option key={r} value={idx}>
                    {r}
                  </option>
                ))}
              </select>

              <select
                className="wb-mini-select"
                aria-label="Vocal scale"
                value={scaleId}
                onChange={(e) => setScaleId(e.target.value as Scale)}
              >
                {SCALES.map((sc) => (
                  <option key={sc.id} value={sc.id}>
                    {sc.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                className="wb-preset-pill"
                disabled={blobs.length === 0}
                onClick={handleSnapAllToScale}
              >
                SNAP
              </button>

              <button
                type="button"
                className="wb-preset-pill"
                aria-label="Reset vocal edits"
                disabled={blobs.length === 0}
                onClick={handleResetBlobs}
              >
                <RotateCcw size={10} aria-hidden="true" />
              </button>
            </div>

            {/* Canvas2D Direct Manipulation Pitch-Blob Grid */}
            <canvas
              ref={canvasRef}
              width={760}
              height={220}
              className="wb-blobs-canvas"
              aria-label="Vocal pitch blob editor"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            />

            {/* Selected Blob Telemetry */}
            <div className="wb-blobs-bar">
              {selectedBlob ? (
                <>
                  <span className="wb-mst-meta">
                    {selectedBlob.unpitched ? 'SIBILANT (LOCKED)' : midiToPitch(selectedBlob.targetMidi)}
                  </span>
                  <span className="wb-mst-meta">DRIFT {Math.round(selectedBlob.driftAmt * 100)}%</span>
                  <span className="wb-mst-meta">VIB {Math.round(selectedBlob.vibScale * 100)}%</span>
                  <span className="wb-mst-meta">
                    FMT {selectedBlob.formantSt > 0 ? '+' : ''}{selectedBlob.formantSt.toFixed(1)}st
                  </span>
                  <span className="wb-mst-meta">
                    GAIN {selectedBlob.gainDb > 0 ? '+' : ''}{selectedBlob.gainDb.toFixed(1)}dB
                  </span>
                </>
              ) : (
                <span className="wb-mst-meta">{statusMsg || 'Drag any voiced note blob vertically to sculpt pitch, vibrato, formant, or gain.'}</span>
              )}
            </div>

            {/* Bottom Vocal Stack Alignment Lane */}
            <div className="wb-blobs-bar" role="region" aria-label="Vocal Stack Alignment">
              <span className="wb-mst-meta">
                <AlignHorizontalJustifyCenter size={11} aria-hidden="true" /> STACK ALIGN
              </span>
              <span className="wb-mst-meta">REF: {activeTrack?.name ?? 'None'}</span>
              <select
                className="wb-mini-select"
                aria-label="Target double track"
                value={alignTargetTrack?.id ?? ''}
                disabled={stackCandidates.length === 0}
                onChange={(e) => setAlignTargetTrackId(e.target.value)}
              >
                <option value="">
                  {stackCandidates.length === 0 ? 'Add 2nd vocal track' : 'Select double track...'}
                </option>
                {stackCandidates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>

              <label className="wb-zone-ctrl">
                <span>TIGHT {Math.round(alignTightness * 100)}%</span>
                <input
                  type="range"
                  aria-label="Stack alignment tightness"
                  min={0.1}
                  max={1}
                  step={0.05}
                  value={alignTightness}
                  onChange={(e) => setAlignTightness(Number(e.target.value))}
                />
              </label>

              <button
                type="button"
                className="wb-btn-xs is-cyan"
                disabled={aligning || !activeClip || !alignTargetTrack?.clips[0]}
                onClick={() => void handleAlignStack()}
              >
                {aligning ? 'ALIGNING...' : 'Align Stack'}
              </button>

              {alignPinCount !== null && (
                <span className="wb-mst-meta">{alignPinCount} anchors synced</span>
              )}
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};
