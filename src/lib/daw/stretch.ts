/**
 * Off-Main-Thread Decoupled Clip Time-Stretching & Elastic Warp (`stretch.ts`)
 * - Routes `elastic`, `spectral`, and `sliced` stretching through clean-room `@rawchunks/dsp` `engine.wasm`
 *   inside the dedicated `worker/bounce.ts` Web Worker (with formant preservation & piecewise warp maps)
 */

import {
  encodeWarpMode,
  resolveClipWarpMode,
  type ClipAnchor,
  type WarpMarker,
  type WarpMode,
} from './types';
import { createStereoAudioBuffer } from './logger';
import type { BounceWorkerResponse, WorkerStretchMode } from './worker/bounce';
import { callBounceWorker } from './worker/pool';

export { encodeWarpMode, resolveClipWarpMode };

function toWorkerStretchMode(mode?: WarpMode): WorkerStretchMode {
  switch (mode) {
    case 'transient':
    case 'sliced':
      return 'sliced';
    case 'solo':
    case 'spectral':
      return 'spectral';
    case 'granular':
      return 'granular';
    case 'polyphonic':
    case 'elastic':
    case 'off':
    case 'repitch':
    default:
      return 'elastic';
  }
}

export interface StretchOptions {
  /** Time stretch multiplier (>1.0 = slower/longer, <1.0 = faster/shorter). */
  timeRatio: number;
  /** Optional independent pitch shift in semitones (default 0). */
  semitones?: number;
  /** Optional independent vocal-tract formant shift in semitones (default 0). */
  formantSemitones?: number;
  /** Preserve original vocal/instrument formants when transposing pitch (default false). */
  formantCompensation?: boolean;
  /** Optional base pitch in Hz for formant preservation (0 = auto-detect). */
  formantBaseHz?: number;
  /** Optional tonality limit in Hz (default 8000 Hz). */
  tonalityHz?: number;
  /** Warp algorithm preset (`elastic` | `spectral` | `sliced` | `granular`). */
  mode?: WarpMode;
}

export interface WarpSegment {
  sourceStartSec: number;
  sourceEndSec: number;
  timelineStartSec: number;
  timelineEndSec: number;
  rate: number; // source seconds per timeline second (>1 = faster, <1 = slower)
}

/**
 * Builds sorted piecewise-linear warp segments from clip warp markers.
 */
export function buildWarpSegments(
  markers: ReadonlyArray<Pick<WarpMarker, 'sourceSec' | 'timelineSec'>>,
  sourceDurationSec: number,
  targetDurationSec?: number,
): WarpSegment[] {
  const safeSrcDur = Math.max(0.01, Number.isFinite(sourceDurationSec) ? sourceDurationSec : 0.01);
  const sorted = markers
    .filter((m) => Number.isFinite(m.sourceSec) && Number.isFinite(m.timelineSec))
    .map((m) => ({
      sourceSec: Math.max(0, Math.min(safeSrcDur, m.sourceSec)),
      timelineSec: Math.max(0, m.timelineSec),
    }))
    .sort((a, b) => a.timelineSec - b.timelineSec || a.sourceSec - b.sourceSec);

  const pts = [...sorted];
  if (pts.length === 0 || pts[0].timelineSec > 1e-4) {
    pts.unshift({ sourceSec: 0, timelineSec: 0 });
  }
  const endTarget =
    targetDurationSec !== undefined && Number.isFinite(targetDurationSec) && targetDurationSec > 0
      ? targetDurationSec
      : Math.max(safeSrcDur, pts[pts.length - 1].timelineSec);
  const last = pts[pts.length - 1];
  if (last.timelineSec < endTarget - 1e-4 || last.sourceSec < safeSrcDur - 1e-4) {
    pts.push({
      sourceSec: safeSrcDur,
      timelineSec: Math.max(endTarget, last.timelineSec + 0.01),
    });
  }

  const segments: WarpSegment[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dtTimeline = b.timelineSec - a.timelineSec;
    const dtSource = b.sourceSec - a.sourceSec;
    if (dtTimeline <= 1e-5) continue;
    const rawRate = dtSource / dtTimeline;
    segments.push({
      sourceStartSec: a.sourceSec,
      sourceEndSec: b.sourceSec,
      timelineStartSec: a.timelineSec,
      timelineEndSec: b.timelineSec,
      rate: Math.max(0.25, Math.min(4.0, Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1.0)),
    });
  }
  return segments;
}

/**
 * Converts clip warp markers into normalized Rust `placement_add_anchor` anchors
 * (`position` in `[0..1]`, `radius` in `[0.004..0.5]`, optional `timeShift` when driving pure anchor warp).
 */
export function warpMarkersToPlacementAnchors(
  markers: ReadonlyArray<Pick<WarpMarker, 'sourceSec' | 'timelineSec'>>,
  clipStartSec: number,
  clipOffsetSec: number,
  clipDurationSec: number,
  opts?: { includeTimeShift?: boolean },
): ClipAnchor[] {
  const dur = Math.max(0.01, Number.isFinite(clipDurationSec) ? clipDurationSec : 0.01);
  const start = Number.isFinite(clipStartSec) ? clipStartSec : 0;
  const offset = Number.isFinite(clipOffsetSec) ? clipOffsetSec : 0;
  const includeShift = opts?.includeTimeShift ?? false;

  const sorted = markers
    .filter((m) => Number.isFinite(m.timelineSec) && Number.isFinite(m.sourceSec))
    .map((m) => ({
      localTimeline: Math.max(0, Math.min(dur, m.timelineSec - start)),
      localSource: Math.max(0, m.sourceSec - offset),
    }))
    .sort((a, b) => a.localTimeline - b.localTimeline);

  if (sorted.length === 0) return [];

  const anchors: ClipAnchor[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    const prevT = i > 0 ? sorted[i - 1].localTimeline : 0;
    const nextT = i + 1 < sorted.length ? sorted[i + 1].localTimeline : dur;
    const span = Math.max(0.02, Math.min(cur.localTimeline - prevT || dur * 0.15, nextT - cur.localTimeline || dur * 0.15));
    const position = Math.max(0, Math.min(1, cur.localTimeline / dur));
    const radius = Math.max(0.004, Math.min(0.5, (span * 0.5) / dur));
    const rawShift = includeShift ? (cur.localSource - cur.localTimeline) / dur : 0;
    const timeShift = Math.max(-0.25, Math.min(0.25, Number.isFinite(rawShift) ? rawShift : 0));
    anchors.push({
      position: Number(position.toFixed(6)),
      radius: Number(radius.toFixed(6)),
      gainDb: 0,
      timeShift: Number(timeShift.toFixed(6)),
      bend: 0,
      smash: 0,
      smooth: 0,
      sharpen: 0,
    });
  }
  return anchors;
}

/**
 * Executes clean-room `@rawchunks/dsp` `engine.wasm` polyphonic time-stretching or piecewise warping
 * off the main thread inside `worker/bounce.ts` with zero-copy ArrayBuffer transfer.
 */
export async function stretchPcmOffThread(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  timeRatio: number,
  semitones = 0,
  opts?: {
    mode?: WorkerStretchMode;
    segments?: WarpSegment[];
    formantSemitones?: number;
    formantCompensation?: boolean;
    formantBaseHz?: number;
    tonalityHz?: number;
  },
): Promise<AudioBuffer> {
  const frames = Math.min(left.length, right.length);
  const lCopy = left.slice(0, frames);
  const rCopy = right.slice(0, frames);
  const res = await callBounceWorker<Extract<BounceWorkerResponse, { ok: true; kind: 'stretchPcm' }>>(
    {
      kind: 'stretchPcm',
      left: lCopy,
      right: rCopy,
      sampleRate: Math.round(sampleRate) || 48000,
      timeRatio,
      semitones,
      ...(opts?.mode ? { mode: opts.mode } : {}),
      ...(opts?.segments ? { segments: opts.segments } : {}),
      ...(opts?.formantSemitones !== undefined ? { formantSemitones: opts.formantSemitones } : {}),
      ...(opts?.formantCompensation !== undefined ? { formantCompensation: opts.formantCompensation } : {}),
      ...(opts?.formantBaseHz !== undefined ? { formantBaseHz: opts.formantBaseHz } : {}),
      ...(opts?.tonalityHz !== undefined ? { tonalityHz: opts.tonalityHz } : {}),
    },
    [lCopy.buffer, rCopy.buffer],
  );
  return createStereoAudioBuffer(res.left, res.right, res.sampleRate);
}

/**
 * Time-stretches an `AudioBuffer` 100% off the main thread via `@rawchunks/dsp` `engine.wasm`.
 */
export async function stretchAudioBuffer(
  source: AudioBuffer,
  opts: StretchOptions,
): Promise<AudioBuffer> {
  const timeRatio = Math.max(0.25, Math.min(4.0, Number(opts.timeRatio) || 1.0));
  const semitones = Number(opts.semitones) || 0;
  const formantSemitones = Number(opts.formantSemitones) || 0;
  const mode: WorkerStretchMode = toWorkerStretchMode(opts.mode);

  if (
    Math.abs(timeRatio - 1.0) < 1e-3 &&
    Math.abs(semitones) < 1e-3 &&
    Math.abs(formantSemitones) < 1e-3
  ) {
    return source;
  }

  const ch0 = source.getChannelData(0);
  const ch1 = source.numberOfChannels > 1 ? source.getChannelData(1) : ch0;
  return stretchPcmOffThread(ch0, ch1, source.sampleRate || 48000, timeRatio, semitones, {
    mode,
    formantSemitones: opts.formantSemitones,
    formantCompensation: opts.formantCompensation,
    formantBaseHz: opts.formantBaseHz,
    tonalityHz: opts.tonalityHz,
  });
}

/**
 * Tempo-follows an `AudioBuffer` from `sourceBpm` to `targetBpm` while preserving pitch & formants.
 */
export async function tempoFollowAudioBuffer(
  source: AudioBuffer,
  sourceBpm: number,
  targetBpm: number,
  opts?: Omit<StretchOptions, 'timeRatio'>,
): Promise<AudioBuffer> {
  const safeSrc = Number.isFinite(sourceBpm) && sourceBpm > 0 ? sourceBpm : 120;
  const safeTgt = Number.isFinite(targetBpm) && targetBpm > 0 ? targetBpm : safeSrc;
  const timeRatio = Math.max(0.25, Math.min(4.0, safeSrc / safeTgt));
  return stretchAudioBuffer(source, { ...opts, timeRatio });
}

/**
 * Detects transient onset slice timestamps (seconds) via half-wave rectified spectral-energy flux.
 */
export function detectTransientSlices(
  source: AudioBuffer,
  opts?: { sensitivity?: number; minSpacingSec?: number },
): number[] {
  const sr = Math.max(8000, source.sampleRate || 48000);
  const frames = source.length;
  if (frames === 0) return [];
  const ch0 = source.getChannelData(0);
  const ch1 = source.numberOfChannels > 1 ? source.getChannelData(1) : ch0;
  const hop = Math.max(128, Math.round(sr * 0.01));
  const win = hop * 2;
  const numBins = Math.floor((frames - win) / hop);
  if (numBins <= 2) return [0];

  const energies = new Float32Array(numBins);
  for (let b = 0; b < numBins; b++) {
    const start = b * hop;
    let sum = 0;
    for (let i = 0; i < win; i++) {
      const s = 0.5 * (ch0[start + i] + ch1[start + i]);
      sum += s * s;
    }
    energies[b] = Math.sqrt(sum / win);
  }

  const flux = new Float32Array(numBins);
  let meanFlux = 0;
  for (let b = 1; b < numBins; b++) {
    const d = Math.max(0, energies[b] - energies[b - 1]);
    flux[b] = d;
    meanFlux += d;
  }
  meanFlux /= Math.max(1, numBins - 1);
  const sens = Math.max(0.05, Math.min(1, opts?.sensitivity ?? 0.5));
  const thresh = Math.max(0.015, meanFlux * (2.6 - sens * 1.6));
  const minSpacingSec = Math.max(0.03, opts?.minSpacingSec ?? 0.08);

  const slices: number[] = [0];
  let lastSec = 0;
  for (let b = 1; b < numBins - 1; b++) {
    if (flux[b] >= thresh && flux[b] >= flux[b - 1] && flux[b] >= flux[b + 1]) {
      const tSec = (b * hop) / sr;
      if (tSec - lastSec >= minSpacingSec) {
        slices.push(Number(tSec.toFixed(4)));
        lastSec = tSec;
      }
    }
  }
  return slices;
}

/**
 * Piecewise warp-marker stretching (`elastic` | `spectral` | `sliced` | `granular`)
 * executed 100% off the main thread via `stretchPcmOffThread` (`worker/bounce.ts`).
 */
export async function warpAudioBuffer(
  source: AudioBuffer,
  markers: ReadonlyArray<Pick<WarpMarker, 'sourceSec' | 'timelineSec'>>,
  opts?: {
    mode?: WarpMode;
    semitones?: number;
    formantSemitones?: number;
    formantCompensation?: boolean;
    formantBaseHz?: number;
    tonalityHz?: number;
    targetDurationSec?: number;
  },
): Promise<AudioBuffer> {
  const mode: WorkerStretchMode = toWorkerStretchMode(opts?.mode);
  const semitones = Number(opts?.semitones) || 0;
  const formantSemitones = Number(opts?.formantSemitones) || 0;
  const segments = buildWarpSegments(markers, source.duration, opts?.targetDurationSec);
  if (segments.length === 0) return source;

  const isIdentity =
    segments.length === 1 &&
    Math.abs(segments[0].rate - 1.0) < 1e-3 &&
    Math.abs(semitones) < 1e-3 &&
    Math.abs(formantSemitones) < 1e-3 &&
    segments[0].sourceStartSec < 1e-4;
  if (isIdentity) return source;

  const ch0 = source.getChannelData(0);
  const ch1 = source.numberOfChannels > 1 ? source.getChannelData(1) : ch0;
  const totalOutSec = segments[segments.length - 1].timelineEndSec;
  const timeRatio = totalOutSec / Math.max(0.01, source.duration);

  return stretchPcmOffThread(ch0, ch1, source.sampleRate || 48000, timeRatio, semitones, {
    mode,
    segments,
    formantSemitones: opts?.formantSemitones,
    formantCompensation: opts?.formantCompensation,
    formantBaseHz: opts?.formantBaseHz,
    tonalityHz: opts?.tonalityHz,
  });
}
