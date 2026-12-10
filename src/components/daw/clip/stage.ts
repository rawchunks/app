import { colorAlpha, readPluginPalette } from '@/components/daw/theme';
import { computeAutoCrossfades, evaluateFadeGain } from '@/lib/daw/clips';
import { dawEngine } from '@/lib/daw/engine';
import { createStereoAudioBuffer } from '@/lib/daw/logger';
import {
  HZ_MAX,
  HZ_MIN,
  clearSpectrograms,
  getSpectrogram,
  renderSpectrogramCanvas2D,
  requestSpectrogram,
} from '@/lib/daw/render/gl';
import {
  clearWavePyramids,
  selectWaveLod,
  type WavePyramid,
} from '@/lib/daw/render/wave';
import { applySpectralEdit, type SpectralEditRequest } from '@/lib/daw/spectral';
import { useDawStore } from '@/lib/daw/store';
import { stretchAudioBuffer, warpAudioBuffer } from '@/lib/daw/stretch';
import type {
  AutomationLane,
  ClipGainPoint,
  DAWClip,
  DAWTrack,
  FadeCurve,
  SpectralMode,
  SpectralTool,
  StageTool,
  WarpMarker,
  WarpMode,
} from '@/lib/daw/types';
import { opfsStore } from '@/lib/daw/worker/pool';

export type { StageTool };

export interface SpectralBoxSelection {
  startSec: number;
  endSec: number;
  lowHz: number;
  highHz: number;
}

export interface SpectralBrushStroke {
  timeSec: number;
  freqHz: number;
  radiusSec: number;
  radiusHz: number;
}

export interface SpectralLassoPoint {
  timeSec: number;
  freqHz: number;
}

export interface SpectralCombSelection {
  startSec: number;
  endSec: number;
  fundamentalHz: number;
  harmonics: number;
  bandwidthHz: number;
}

export interface SpectralDraft {
  trackId: string;
  clipId: string;
  tool: SpectralTool;
  box?: SpectralBoxSelection;
  brushStrokes?: SpectralBrushStroke[];
  lassoPoints?: SpectralLassoPoint[];
  comb?: SpectralCombSelection;
}

export const SPEC_MIN_HZ = HZ_MIN;
export const SPEC_MAX_HZ = HZ_MAX;

export const FADE_CURVE_ORDER: readonly FadeCurve[] = ['equalPower', 'linear', 'log', 'exp'];

export function clipCacheKey(
  trackId: string,
  clip: Pick<DAWClip, 'id' | 'url' | 'opfsKey' | 'offset' | 'duration'>,
  stereoSplit: boolean,
  rev: number,
): string {
  const sourceId = clip.opfsKey || clip.url || clip.id;
  return `${trackId}:${clip.id}:${sourceId}:${(clip.offset || 0).toFixed(2)}:${(clip.duration || 0).toFixed(2)}:${stereoSplit ? 'st' : 'mo'}:r${rev}`;
}

export function clipSpectrogramKey(clip: Pick<DAWClip, 'id' | 'url' | 'opfsKey'>): string {
  return clip.opfsKey || clip.url || clip.id;
}

export function clipGainDbToY(gainDb: number, cssH: number): number {
  const norm = Math.max(0, Math.min(1, (gainDb + 24) / 36));
  const pad = Math.min(10, Math.max(4, cssH * 0.12));
  return Math.max(pad, Math.min(cssH - pad, cssH - pad - norm * Math.max(1, cssH - pad * 2)));
}

export function yToClipGainDb(localY: number, cssH: number): number {
  const pad = Math.min(10, Math.max(4, cssH * 0.12));
  const usable = Math.max(1, cssH - pad * 2);
  const norm = Math.max(0, Math.min(1, 1 - (localY - pad) / usable));
  return Number((norm * 36 - 24).toFixed(1));
}

export function nextFadeCurve(current: FadeCurve | undefined): FadeCurve {
  const idx = FADE_CURVE_ORDER.indexOf(current ?? 'equalPower');
  return FADE_CURVE_ORDER[(idx + 1) % FADE_CURVE_ORDER.length];
}

export function yRatioToHz(yRatio: number): number {
  const clamped = Math.max(0, Math.min(1, 1 - yRatio));
  const hz = SPEC_MIN_HZ * Math.pow(SPEC_MAX_HZ / SPEC_MIN_HZ, clamped);
  return Math.round(hz);
}

export function hzToYRatio(hz: number): number {
  const clamped = Math.max(SPEC_MIN_HZ, Math.min(SPEC_MAX_HZ, hz));
  const norm = Math.log(clamped / SPEC_MIN_HZ) / Math.log(SPEC_MAX_HZ / SPEC_MIN_HZ);
  return Math.max(0, Math.min(1, 1 - norm));
}

export function formatHzLabel(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(1)}k` : `${Math.round(hz)}`;
}

export function formatClipGainDb(gainDb: number | undefined): string {
  const val = Number.isFinite(gainDb) ? Number(gainDb) : 0;
  if (Math.abs(val) < 0.05) return '0.0 dB';
  return `${val > 0 ? '+' : ''}${val.toFixed(1)} dB`;
}

export function findClipAtTime(clips: readonly DAWClip[], timeSec: number): DAWClip | null {
  for (let i = clips.length - 1; i >= 0; i--) {
    const c = clips[i];
    if (timeSec >= c.startTime - 0.01 && timeSec <= c.startTime + c.duration + 0.01) {
      return c;
    }
  }
  return null;
}

export function getSpectralDraftTimeSpan(draft: SpectralDraft): { startSec: number; endSec: number } | null {
  if (draft.box && draft.box.endSec > draft.box.startSec) {
    return { startSec: draft.box.startSec, endSec: draft.box.endSec };
  }
  if (draft.comb && draft.comb.endSec > draft.comb.startSec) {
    return { startSec: draft.comb.startSec, endSec: draft.comb.endSec };
  }
  if (draft.brushStrokes && draft.brushStrokes.length > 0) {
    let minT = Infinity;
    let maxT = -Infinity;
    for (const s of draft.brushStrokes) {
      if (s.timeSec - s.radiusSec < minT) minT = s.timeSec - s.radiusSec;
      if (s.timeSec + s.radiusSec > maxT) maxT = s.timeSec + s.radiusSec;
    }
    if (maxT > minT) return { startSec: Math.max(0, minT), endSec: maxT };
  }
  if (draft.lassoPoints && draft.lassoPoints.length >= 3) {
    let minT = Infinity;
    let maxT = -Infinity;
    for (const p of draft.lassoPoints) {
      if (p.timeSec < minT) minT = p.timeSec;
      if (p.timeSec > maxT) maxT = p.timeSec;
    }
    if (maxT > minT) return { startSec: Math.max(0, minT), endSec: maxT };
  }
  return null;
}

export function createAudioBufferFromChannels(
  channels: readonly Float32Array[],
  sampleRate: number,
): AudioBuffer {
  const numCh = Math.max(1, channels.length);
  const length = Math.max(1, channels[0]?.length ?? 1);
  if (typeof AudioBuffer !== 'undefined') {
    try {
      const buf = new AudioBuffer({ numberOfChannels: numCh, length, sampleRate });
      for (let ch = 0; ch < numCh; ch++) {
        const src = channels[ch] ?? channels[0];
        if (src) buf.getChannelData(ch).set(src.subarray(0, length));
      }
      return buf;
    } catch (err) {
      console.warn('[clip/stage] AudioBuffer constructor unavailable', err);
    }
  }
  if (typeof OfflineAudioContext !== 'undefined') {
    const ctx = new OfflineAudioContext(numCh, length, sampleRate);
    const buf = ctx.createBuffer(numCh, length, sampleRate);
    for (let ch = 0; ch < numCh; ch++) {
      const src = channels[ch] ?? channels[0];
      if (src) buf.getChannelData(ch).set(src.subarray(0, length));
    }
    return buf;
  }
  const left = channels[0] ? new Float32Array(channels[0].subarray(0, length)) : new Float32Array(length);
  const right = channels[1] ? new Float32Array(channels[1].subarray(0, length)) : new Float32Array(left);
  return createStereoAudioBuffer(left, right, sampleRate);
}

async function resolveClipAudioBuffer(trackId: string, clip: DAWClip): Promise<AudioBuffer | null> {
  const resident = dawEngine.getClipAudioBuffer(trackId, clip.id);
  if (resident && resident.length > 0) return resident;
  if (clip.buffer && clip.buffer.length > 0) return clip.buffer;
  if (!clip.url) return null;

  const response = await fetch(clip.url);
  if (!response.ok) return null;
  const arrayBuf = await response.arrayBuffer();
  const AudioCtx =
    typeof window !== 'undefined'
      ? window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;
  if (!AudioCtx) return null;
  const ctx = new AudioCtx();
  try {
    return await ctx.decodeAudioData(arrayBuf.slice(0));
  } finally {
    void ctx.close().catch((err) => {
      console.warn('[clip/stage] failed to close decode AudioContext', err);
    });
  }
}

const trackedSpectralUrls: string[] = [];
const MAX_TRACKED_SPECTRAL_URLS = 48;

function isUrlReferencedInStore(url: string): boolean {
  const s = useDawStore.getState();
  for (const t of s.tracks) {
    if (t.clips.some((c) => c.url === url)) return true;
  }
  for (const snap of [...s.past, ...s.future]) {
    for (const t of snap.tracks) {
      if (t.clips.some((c) => c.url === url)) return true;
    }
  }
  return false;
}

function trackSpectralBlobUrl(url: string): void {
  if (!url.startsWith('blob:')) return;
  trackedSpectralUrls.push(url);
  while (trackedSpectralUrls.length > MAX_TRACKED_SPECTRAL_URLS) {
    const oldest = trackedSpectralUrls.shift();
    if (oldest && !isUrlReferencedInStore(oldest) && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(oldest);
      } catch (err) {
        console.warn('[clip/stage] failed to revoke tracked spectral URL', err);
      }
    }
  }
}

export function revokeUnreferencedSpectralUrls(): number {
  let revoked = 0;
  for (let i = trackedSpectralUrls.length - 1; i >= 0; i--) {
    const url = trackedSpectralUrls[i];
    if (!isUrlReferencedInStore(url)) {
      trackedSpectralUrls.splice(i, 1);
      if (typeof URL.revokeObjectURL === 'function') {
        try {
          URL.revokeObjectURL(url);
          revoked++;
        } catch (err) {
          console.warn('[clip/stage] failed to revoke unreferenced spectral URL', err);
        }
      }
    }
  }
  return revoked;
}

async function persistWavBlobToOpfs(
  prefix: 'spectral' | 'warp',
  trackId: string,
  clipId: string,
  wavBlob: Blob | undefined,
): Promise<string | undefined> {
  if (typeof wavBlob?.arrayBuffer !== 'function') return undefined;
  const candidateKey = `${prefix}:${trackId}:${clipId}:${Date.now().toString(36)}`;
  try {
    const ab = await wavBlob.arrayBuffer();
    await opfsStore.put(candidateKey, ab, 'audio/wav');
    return candidateKey;
  } catch (err) {
    console.warn(`[clip/stage] failed to persist ${prefix} audio to OPFS`, err);
    return undefined;
  }
}

export async function executeSpectralSurgery(params: {
  trackId: string;
  clip: DAWClip;
  draft: SpectralDraft;
  gainDb: number;
  fftSize?: 2048 | 4096;
  combHarmonics?: number;
  mode: 'apply' | 'residual';
}): Promise<{ durationMs: number; editedBuffer?: AudioBuffer; url?: string; opfsKey?: string }> {
  const { trackId, clip, draft, gainDb, fftSize = 2048, combHarmonics, mode } = params;
  const buf = await resolveClipAudioBuffer(trackId, clip);
  if (!buf || buf.length === 0) {
    throw new Error('Clip audio is still loading — try again in a moment');
  }

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    channels.push(new Float32Array(buf.getChannelData(ch)));
  }

  const toLocalSec = (timelineSec: number) =>
    Math.max(0, Math.min(buf.duration, timelineSec - (clip.startTime || 0) + (clip.offset || 0)));

  const req: SpectralEditRequest = {
    channels,
    sampleRate: buf.sampleRate,
    tool: draft.tool,
    gainDb,
    fftSize,
    ...(draft.box
      ? {
          box: {
            startSec: toLocalSec(draft.box.startSec),
            endSec: toLocalSec(draft.box.endSec),
            lowHz: draft.box.lowHz,
            highHz: draft.box.highHz,
          },
        }
      : {}),
    ...(draft.brushStrokes && draft.brushStrokes.length > 0
      ? {
          brushStrokes: draft.brushStrokes.map((s) => ({
            timeSec: toLocalSec(s.timeSec),
            freqHz: s.freqHz,
            radiusSec: s.radiusSec,
            radiusHz: s.radiusHz,
          })),
        }
      : {}),
    ...(draft.lassoPoints && draft.lassoPoints.length >= 3
      ? {
          lassoPoints: draft.lassoPoints.map((p) => ({
            timeSec: toLocalSec(p.timeSec),
            freqHz: p.freqHz,
          })),
        }
      : {}),
    ...(draft.comb
      ? {
          comb: {
            startSec: toLocalSec(draft.comb.startSec),
            endSec: toLocalSec(draft.comb.endSec),
            fundamentalHz: draft.comb.fundamentalHz,
            harmonics: combHarmonics ?? draft.comb.harmonics,
            bandwidthHz: draft.comb.bandwidthHz,
          },
        }
      : {}),
  };

  const result = await applySpectralEdit(req);

  if (mode === 'residual') {
    const timeSpan = getSpectralDraftTimeSpan(draft);
    const startSample = timeSpan
      ? Math.max(0, Math.floor((toLocalSec(timeSpan.startSec) - 0.05) * buf.sampleRate))
      : 0;
    const endSample = timeSpan
      ? Math.min(buf.length, Math.ceil((toLocalSec(timeSpan.endSec) + 0.05) * buf.sampleRate))
      : buf.length;
    const sliced =
      endSample > startSample + 64
        ? result.residual.map((ch) => ch.subarray(startSample, endSample))
        : result.residual;
    await dawEngine.auditionBuffer(sliced, buf.sampleRate);
    return { durationMs: result.durationMs };
  }

  const editedBuffer = createAudioBufferFromChannels(result.edited, buf.sampleRate);
  useDawStore.getState().pushHistory();

  const applied = await dawEngine.applyAudioBufferToClip(trackId, clip.id, editedBuffer, clip.startTime || 0);
  trackSpectralBlobUrl(applied.url);

  const opfsKey = await persistWavBlobToOpfs('spectral', trackId, clip.id, applied.wavBlob);

  // Commit new clip URL & OPFS key to store so Undo/Redo & reloads restore exact audio
  useDawStore.setState((state) => ({
    tracks: state.tracks.map((t) =>
      t.id !== trackId
        ? t
        : {
            ...t,
            clips: t.clips.map((c) =>
              c.id === clip.id
                ? {
                    ...c,
                    url: applied.url,
                    ...(opfsKey ? { opfsKey } : {}),
                    buffer: editedBuffer,
                  }
                : c,
            ),
          },
    ),
  }));

  clearWavePyramids();
  clearSpectrograms();
  if (editedBuffer.length >= 64) {
    const specKey = clipSpectrogramKey({ id: clip.id, url: applied.url, opfsKey });
    void requestSpectrogram(specKey, editedBuffer.getChannelData(0), editedBuffer.sampleRate || 48000, {
      duration: editedBuffer.duration,
    }).catch((err) => {
      console.warn('[clip/stage] spectrogram refresh failed after spectral edit', err);
    });
  }

  revokeUnreferencedSpectralUrls();
  return {
    durationMs: result.durationMs,
    editedBuffer,
    url: applied.url,
    ...(opfsKey ? { opfsKey } : {}),
  };
}

const warpedClipCache = new Map<string, { url: string; buffer: AudioBuffer; opfsKey?: string }>();
const MAX_WARPED_CLIP_CACHE = 16;

/**
 * Builds non-destructive tempo-following `WarpMarker[]` mapping the clip's original source
 * span from `detectedBpm` to `targetBpm`. Idempotent across repeated auto-warp runs because
 * the underlying clip source audio (`url`/`buffer`/`opfsKey`) is never overwritten.
 */
export function buildAutoWarpMarkers(
  clip: Pick<DAWClip, 'startTime' | 'offset' | 'duration' | 'warpMarkers'>,
  sourceDurationSec: number,
  detectedBpm: number,
  targetBpm: number,
  beatsSec: readonly number[] = [],
): { markers: WarpMarker[]; warpedDurationSec: number; timeRatio: number } {
  const safeSrcDur = Math.max(0.05, Number.isFinite(sourceDurationSec) ? sourceDurationSec : 0.05);
  const safeDetected = Number.isFinite(detectedBpm) && detectedBpm > 0 ? detectedBpm : 120;
  const safeTarget = Number.isFinite(targetBpm) && targetBpm > 0 ? targetBpm : safeDetected;
  const timeRatio = Math.max(0.25, Math.min(4.0, safeDetected / safeTarget));
  const clipStart = Number.isFinite(clip.startTime) ? clip.startTime : 0;
  const clipOffset = Math.max(
    0,
    Math.min(safeSrcDur - 0.01, Number.isFinite(clip.offset) ? clip.offset : 0),
  );

  // Preserve the original source span on repeated runs via the furthest existing marker's sourceSec
  const existingMaxSource =
    clip.warpMarkers && clip.warpMarkers.length > 0
      ? Math.max(...clip.warpMarkers.map((m) => m.sourceSec))
      : null;
  const sourceEnd =
    existingMaxSource !== null && existingMaxSource > clipOffset + 0.01
      ? Math.min(safeSrcDur, existingMaxSource)
      : Math.min(safeSrcDur, clipOffset + Math.max(0.05, clip.duration || safeSrcDur - clipOffset));
  const sourceSpan = Math.max(0.05, sourceEnd - clipOffset);
  const warpedDurationSec = Number((sourceSpan * timeRatio).toFixed(4));

  const sourcePoints: number[] = [clipOffset];
  for (const beat of beatsSec) {
    if (
      Number.isFinite(beat) &&
      beat > clipOffset + 0.01 &&
      beat < sourceEnd - 0.01 &&
      sourcePoints.length < 63
    ) {
      sourcePoints.push(beat);
    }
  }
  sourcePoints.push(sourceEnd);

  const markers: WarpMarker[] = sourcePoints.map((srcSec, idx) => {
    const localSrc = srcSec - clipOffset;
    const timelineSec = clipStart + localSrc * timeRatio;
    return {
      id: `aw-${idx}-${Math.round(srcSec * 1000)}`,
      sourceSec: Number(srcSec.toFixed(4)),
      timelineSec: Number(timelineSec.toFixed(4)),
    };
  });

  return { markers, warpedDurationSec, timeRatio };
}

/**
 * Renders and caches stretched/warped PCM off-thread (`elastic`, `sliced`, `granular`)
 * into an immutable derived cache entry without ever overwriting the original clip's
 * `url`, `buffer`, `opfsKey`, or live resident engine source buffer.
 */
export async function renderWarpedClipCache(
  trackId: string,
  clip: DAWClip,
  mode: WarpMode = 'elastic',
): Promise<{ url: string; buffer: AudioBuffer; opfsKey?: string } | null> {
  const markers = clip.warpMarkers ?? [];
  if (markers.length === 0) return null;
  const buf = await resolveClipAudioBuffer(trackId, clip);
  if (!buf || buf.length === 0) return null;

  const sourceId = clip.opfsKey || clip.url || clip.id;
  const sig = `${trackId}:${clip.id}:${sourceId}:${mode}:${markers
    .map((m) => `${m.timelineSec.toFixed(3)}:${m.sourceSec.toFixed(3)}`)
    .join(',')}`;
  const hit = warpedClipCache.get(sig);
  if (hit) return hit;

  const localMarkers = markers.map((m) => ({
    id: m.id,
    sourceSec: Math.max(0, m.sourceSec - (clip.offset || 0)),
    timelineSec: Math.max(0, m.timelineSec - (clip.startTime || 0)),
  }));

  const stretched =
    localMarkers.length >= 1
      ? await warpAudioBuffer(buf, localMarkers, {
          mode,
          targetDurationSec: clip.duration || buf.duration,
        })
      : await stretchAudioBuffer(buf, { timeRatio: 1, mode });

  const sr = stretched.sampleRate || buf.sampleRate || 48000;
  const ch0 = stretched.getChannelData(0);
  const ch1 = stretched.numberOfChannels > 1 ? stretched.getChannelData(1) : ch0;
  const wavBlob = dawEngine.encodeWavBlob([ch0, ch1], sr, stretched.length, false);
  const derivedUrl =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(wavBlob)
      : '';
  if (derivedUrl) {
    trackSpectralBlobUrl(derivedUrl);
  }
  const opfsKey = await persistWavBlobToOpfs('warp', trackId, clip.id, wavBlob);

  const entry = { url: derivedUrl, buffer: stretched, ...(opfsKey ? { opfsKey } : {}) };
  warpedClipCache.delete(sig);
  while (warpedClipCache.size >= MAX_WARPED_CLIP_CACHE) {
    const oldest = warpedClipCache.keys().next().value;
    if (oldest !== undefined) warpedClipCache.delete(oldest);
    else break;
  }
  warpedClipCache.set(sig, entry);
  return entry;
}

function drawChannelSegment(
  ctx: CanvasRenderingContext2D,
  mins: Float32Array,
  maxs: Float32Array,
  rms: Float32Array,
  x0: number,
  width: number,
  topY: number,
  height: number,
  startFrac: number,
  endFrac: number,
  color: string,
  rmsColor: string,
  gainLinear: number,
  alpha: number,
  centerLineColor: string,
  minsR?: Float32Array,
  maxsR?: Float32Array,
  rmsR?: Float32Array,
): void {
  const totalBins = mins.length;
  if (totalBins === 0 || width <= 0 || height <= 0) return;

  const midY = topY + height * 0.5;
  const halfH = height * 0.47;
  const startBin = Math.max(0, Math.floor(startFrac * totalBins));
  const endBin = Math.min(totalBins, Math.ceil(endFrac * totalBins));
  const visibleBins = Math.max(1, endBin - startBin);
  const cols = Math.min(Math.max(2, Math.ceil(width)), visibleBins);
  const mergeStereo = Boolean(minsR && maxsR && rmsR && minsR.length === totalBins);

  ctx.save();
  ctx.globalAlpha = alpha;

  ctx.strokeStyle = centerLineColor;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x0, midY);
  ctx.lineTo(x0 + width, midY);
  ctx.stroke();

  ctx.fillStyle = color;
  ctx.beginPath();
  for (let c = 0; c < cols; c++) {
    const x = x0 + (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const b1 = Math.max(b0 + 1, startBin + Math.floor(((c + 1) * visibleBins) / cols));
    let mx = 0;
    for (let b = b0; b < b1 && b < totalBins; b++) {
      if (maxs[b] > mx) mx = maxs[b];
      if (mergeStereo && maxsR![b] > mx) mx = maxsR![b];
    }
    const y = midY - Math.min(1, mx * gainLinear) * halfH;
    if (c === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let c = cols - 1; c >= 0; c--) {
    const x = x0 + (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const b1 = Math.max(b0 + 1, startBin + Math.floor(((c + 1) * visibleBins) / cols));
    let mn = 0;
    for (let b = b0; b < b1 && b < totalBins; b++) {
      if (mins[b] < mn) mn = mins[b];
      if (mergeStereo && minsR![b] < mn) mn = minsR![b];
    }
    const y = midY - Math.max(-1, mn * gainLinear) * halfH;
    ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = rmsColor;
  ctx.beginPath();
  for (let c = 0; c < cols; c++) {
    const x = x0 + (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const idx = Math.min(totalBins - 1, b0);
    const r = mergeStereo ? Math.max(rms[idx] || 0, rmsR![idx] || 0) : rms[idx] || 0;
    const y = midY - Math.min(1, r * gainLinear) * halfH * 0.85;
    if (c === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let c = cols - 1; c >= 0; c--) {
    const x = x0 + (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const idx = Math.min(totalBins - 1, b0);
    const r = mergeStereo ? Math.max(rms[idx] || 0, rmsR![idx] || 0) : rms[idx] || 0;
    const y = midY + Math.min(1, r * gainLinear) * halfH * 0.85;
    ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();

  ctx.restore();
}

const SPECTRAL_AXIS_TICKS_FULL: ReadonlyArray<{ hz: number; label: string }> = [
  { hz: 20000, label: '20k' },
  { hz: 8000, label: '8k' },
  { hz: 3000, label: '3k' },
  { hz: 1000, label: '1k' },
  { hz: 300, label: '300' },
  { hz: 100, label: '100' },
  { hz: 20, label: '20' },
];

const SPECTRAL_AXIS_TICKS_COMPACT: ReadonlyArray<{ hz: number; label: string }> = [
  { hz: 20000, label: '20k' },
  { hz: 8000, label: '8k' },
  { hz: 3000, label: '3k' },
  { hz: 1000, label: '1k' },
  { hz: 200, label: '200' },
  { hz: 40, label: '40' },
];

function drawSpectralFreqAxis(
  ctx: CanvasRenderingContext2D,
  cssW: number,
  cssH: number,
): void {
  if (cssH < 88 || cssW < 80) return;
  const palette = readPluginPalette();
  const ticks = cssH >= 150 ? SPECTRAL_AXIS_TICKS_FULL : SPECTRAL_AXIS_TICKS_COMPACT;
  const stripW = 34;

  ctx.save();
  ctx.fillStyle = colorAlpha(palette.surface0, 0.72);
  ctx.fillRect(0, 0, stripW, cssH);

  ctx.strokeStyle = colorAlpha(palette.ink, 0.08);
  ctx.lineWidth = 1;
  ctx.font = '700 10px "Courier New", monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';

  for (const tick of ticks) {
    const rawY = hzToYRatio(tick.hz) * cssH;
    const y = Math.max(9, Math.min(cssH - 9, rawY));
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    ctx.moveTo(stripW, y);
    ctx.lineTo(cssW, y);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = tick.hz === 3000 ? colorAlpha(palette.amber, 0.92) : colorAlpha(palette.inkDim, 0.85);
    ctx.fillText(tick.label, stripW - 5, y);
  }
  ctx.restore();
}

export function drawClipSCurveFades(
  ctx: CanvasRenderingContext2D,
  clip: DAWClip,
  cssW: number,
  cssH: number,
  viewStart: number,
  viewEnd: number,
  activeSide: 'in' | 'out' | null,
): void {
  const fadeIn = Math.max(0, clip.fadeIn ?? 0);
  const fadeOut = Math.max(0, clip.fadeOut ?? 0);
  if (fadeIn <= 0.005 && fadeOut <= 0.005) return;

  const span = Math.max(0.001, viewEnd - viewStart);
  const cStart = Math.max(0, clip.startTime || 0);
  const cDur = Math.max(0.01, clip.duration || 0.01);
  const cEnd = cStart + cDur;
  if (cEnd <= viewStart || cStart >= viewEnd) return;

  const x0 = Math.max(0, ((cStart - viewStart) / span) * cssW);
  const x1 = Math.min(cssW, ((cEnd - viewStart) / span) * cssW);
  if (x1 <= x0 + 0.5) return;

  const palette = readPluginPalette();
  const shadeFill = colorAlpha(palette.surface0, 0.56);
  const curve: FadeCurve = clip.fadeCurve ?? 'equalPower';
  const inShape = clip.fadeInShape ?? 0;
  const inBend = clip.fadeInBend ?? 0;
  const outShape = clip.fadeOutShape ?? 0;
  const outBend = clip.fadeOutBend ?? 0;

  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, 0, x1 - x0, cssH);
  ctx.clip();

  if (fadeIn > 0.005) {
    const fx0 = ((cStart - viewStart) / span) * cssW;
    const fx1 = ((Math.min(cEnd, cStart + fadeIn) - viewStart) / span) * cssW;
    const fw = fx1 - fx0;
    if (fw > 0.5) {
      const steps = Math.max(16, Math.min(64, Math.round(fw / 2.5)));
      ctx.fillStyle = shadeFill;
      ctx.beginPath();
      ctx.moveTo(fx0, 0);
      for (let i = 0; i <= steps; i++) {
        const frac = i / steps;
        const gx = fx0 + frac * fw;
        const gain = evaluateFadeGain(frac, curve, false, inShape, inBend);
        ctx.lineTo(gx, (1 - gain) * cssH);
      }
      ctx.lineTo(fx1, 0);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = activeSide === 'in' ? palette.accent : colorAlpha(palette.primary, 0.92);
      ctx.lineWidth = activeSide === 'in' ? 2 : 1.6;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const frac = i / steps;
        const gx = fx0 + frac * fw;
        const gain = evaluateFadeGain(frac, curve, false, inShape, inBend);
        const gy = (1 - gain) * cssH;
        if (i === 0) ctx.moveTo(gx, gy);
        else ctx.lineTo(gx, gy);
      }
      ctx.stroke();

      if (fw >= 22 && inBend > 0.02) {
        const midX = fx0 + fw * 0.5;
        const midGain = evaluateFadeGain(0.5, curve, false, inShape, inBend);
        ctx.fillStyle = colorAlpha(palette.accent, 0.35);
        ctx.beginPath();
        ctx.arc(midX, (1 - midGain) * cssH, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  if (fadeOut > 0.005) {
    const fx0 = ((Math.max(cStart, cEnd - fadeOut) - viewStart) / span) * cssW;
    const fx1 = ((cEnd - viewStart) / span) * cssW;
    const fw = fx1 - fx0;
    if (fw > 0.5) {
      const steps = Math.max(16, Math.min(64, Math.round(fw / 2.5)));
      ctx.fillStyle = shadeFill;
      ctx.beginPath();
      ctx.moveTo(fx0, 0);
      for (let i = 0; i <= steps; i++) {
        const frac = i / steps;
        const gx = fx0 + frac * fw;
        const gain = evaluateFadeGain(frac, curve, true, outShape, outBend);
        ctx.lineTo(gx, (1 - gain) * cssH);
      }
      ctx.lineTo(fx1, 0);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = activeSide === 'out' ? palette.accent : colorAlpha(palette.primary, 0.92);
      ctx.lineWidth = activeSide === 'out' ? 2 : 1.6;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const frac = i / steps;
        const gx = fx0 + frac * fw;
        const gain = evaluateFadeGain(frac, curve, true, outShape, outBend);
        const gy = (1 - gain) * cssH;
        if (i === 0) ctx.moveTo(gx, gy);
        else ctx.lineTo(gx, gy);
      }
      ctx.stroke();

      if (fw >= 22 && outBend > 0.02) {
        const midX = fx0 + fw * 0.5;
        const midGain = evaluateFadeGain(0.5, curve, true, outShape, outBend);
        ctx.fillStyle = colorAlpha(palette.accent, 0.35);
        ctx.beginPath();
        ctx.arc(midX, (1 - midGain) * cssH, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  ctx.restore();
}

export function drawAutoCrossfades(
  ctx: CanvasRenderingContext2D,
  clips: readonly DAWClip[],
  cssW: number,
  cssH: number,
  viewStart: number,
  viewEnd: number,
): void {
  if (clips.length < 2) return;
  const regions = computeAutoCrossfades(clips);
  if (regions.length === 0) return;

  const palette = readPluginPalette();
  const span = Math.max(0.001, viewEnd - viewStart);
  const byId = new Map(clips.map((c) => [c.id, c]));

  ctx.save();
  for (const xf of regions) {
    if (xf.endSec <= viewStart || xf.startSec >= viewEnd) continue;
    const x0 = ((xf.startSec - viewStart) / span) * cssW;
    const x1 = ((xf.endSec - viewStart) / span) * cssW;
    const w = x1 - x0;
    if (w < 2) continue;

    const leftClip = byId.get(xf.leftClipId);
    const rightClip = byId.get(xf.rightClipId);
    const outCurve: FadeCurve = leftClip?.fadeCurve ?? 'equalPower';
    const inCurve: FadeCurve = rightClip?.fadeCurve ?? 'equalPower';
    const outShape = leftClip?.fadeOutShape ?? 0;
    const outBend = leftClip?.fadeOutBend ?? 0;
    const inShape = rightClip?.fadeInShape ?? 0;
    const inBend = rightClip?.fadeInBend ?? 0;

    ctx.fillStyle = colorAlpha(palette.amber, 0.14);
    ctx.fillRect(x0, 0, w, cssH);

    ctx.strokeStyle = colorAlpha(palette.amber, 0.42);
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 2]);
    ctx.beginPath();
    ctx.moveTo(x0, 0);
    ctx.lineTo(x0, cssH);
    ctx.moveTo(x1, 0);
    ctx.lineTo(x1, cssH);
    ctx.stroke();
    ctx.setLineDash([]);

    const steps = Math.max(14, Math.min(48, Math.round(w / 2.5)));
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    ctx.strokeStyle = palette.amber;
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const x = x0 + t * w;
      const gOut = evaluateFadeGain(t, outCurve, true, outShape, outBend);
      const y = (1 - gOut) * cssH;
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const x = x0 + t * w;
      const gIn = evaluateFadeGain(t, inCurve, false, inShape, inBend);
      const y = (1 - gIn) * cssH;
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    const midX = x0 + w * 0.5;
    const midG =
      (evaluateFadeGain(0.5, outCurve, true, outShape, outBend) +
        evaluateFadeGain(0.5, inCurve, false, inShape, inBend)) *
      0.5;
    ctx.fillStyle = palette.ink;
    ctx.beginPath();
    ctx.arc(midX, (1 - midG) * cssH, 2.5, 0, Math.PI * 2);
    ctx.fill();

    if (w >= 38 && cssH >= 28) {
      const label = `X ${xf.durationSec.toFixed(2)}s`;
      ctx.font = 'bold 9px "Courier New", monospace';
      const tw = ctx.measureText(label).width;
      const bx = midX - (tw + 8) * 0.5;
      ctx.fillStyle = colorAlpha(palette.surface0, 0.86);
      ctx.fillRect(bx, 2, tw + 8, 12);
      ctx.fillStyle = palette.amber;
      ctx.fillText(label, bx + 4, 10.5);
    }
  }
  ctx.restore();
}

export function drawClipGainEnvelope(
  ctx: CanvasRenderingContext2D,
  clip: DAWClip,
  points: readonly ClipGainPoint[],
  cssW: number,
  cssH: number,
  viewStart: number,
  viewEnd: number,
  activePointIndex: number | null = null,
): void {
  if (points.length === 0 || cssW <= 0 || cssH <= 0) return;
  const palette = readPluginPalette();
  const span = Math.max(0.001, viewEnd - viewStart);
  const cStart = Math.max(0, clip.startTime || 0);
  const sorted = [...points].sort((a, b) => a.relSec - b.relSec);

  ctx.save();
  ctx.strokeStyle = colorAlpha(palette.accent, 0.9);
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  sorted.forEach((pt, idx) => {
    const x = ((cStart + pt.relSec - viewStart) / span) * cssW;
    const y = clipGainDbToY(pt.gainDb, cssH);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  sorted.forEach((pt, idx) => {
    const x = ((cStart + pt.relSec - viewStart) / span) * cssW;
    if (x < -6 || x > cssW + 6) return;
    const y = clipGainDbToY(pt.gainDb, cssH);
    const isActive = activePointIndex === idx;
    ctx.fillStyle = isActive ? palette.primary : palette.accent;
    ctx.strokeStyle = palette.surface0;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(x, y, isActive ? 4.8 : 3.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  });
  ctx.restore();
}