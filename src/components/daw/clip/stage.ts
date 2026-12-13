import { colorAlpha, readPluginPalette } from '@/components/daw/theme';
import { sculptWaveLod } from '@/lib/audio/sculpt';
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
import {
  isIdentityWaveSculpt,
  type AutomationLane,
  type ClipGainPoint,
  type DAWClip,
  type DAWTrack,
  type FadeCurve,
  type SpectralMode,
  type SpectralTool,
  type StageTool,
  type WarpMarker,
  type WarpMode,
  type WaveSculptState,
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

export function computeClipWindowFracs(
  clip: DAWClip,
  pyrDuration: number,
): { effOffset: number; startFrac: number; endFrac: number } {
  const cDur = Math.max(0.01, clip.duration || pyrDuration || 0.01);
  const pyrDur = Math.max(0.01, pyrDuration > 0 ? pyrDuration : cDur);
  const clipOff = Math.max(0, clip.offset || 0);
  const isPreSliced = clipOff > 0.01 && pyrDur < clipOff + cDur - 0.05;
  const effOffset = isPreSliced ? 0 : clipOff;
  const startFrac = Math.max(0, Math.min(0.999, effOffset / pyrDur));
  const endFrac = Math.max(startFrac + 0.0005, Math.min(1, (effOffset + cDur) / pyrDur));
  return { effOffset, startFrac, endFrac };
}

export interface MasterCompositeLayer {
  track: DAWTrack;
  clip: DAWClip;
  pyramid: WavePyramid;
  color: string;
  sculpt?: WaveSculptState;
}

export interface MasterBaseLayer {
  clip: DAWClip;
  pyramid: WavePyramid;
  sculpt?: WaveSculptState;
}

/**
 * Draws a jewel-toned proportional multi-stem composite waveform on the Master stage
 * so each active stem (Vocals Cyan, Drums Orange, Bass Amber, Synth Violet, Guitar/Other Emerald)
 * renders its real spectral/amplitude share instead of flattening Master to monochrome.
 * When Master itself is unmuted and carries full-mix audio, uncovered timeline slices
 * (e.g. when isolated stems are muted or shorter than the song) retain Master's base envelope.
 */
export function drawMasterCompositeLayers(params: {
  ctx: CanvasRenderingContext2D;
  layers: readonly MasterCompositeLayer[];
  cssW: number;
  cssH: number;
  viewStart: number;
  viewEnd: number;
  selectedTrackId?: string;
  baseLayers?: readonly MasterBaseLayer[];
  baseColor?: string;
  baseRmsColor?: string;
  masterVolume?: number;
}): void {
  const {
    ctx,
    layers,
    cssW,
    cssH,
    viewStart,
    viewEnd,
    selectedTrackId,
    baseLayers,
    baseColor,
    baseRmsColor,
    masterVolume = 1,
  } = params;
  if (layers.length === 0 || cssW <= 0 || cssH <= 0) return;

  const palette = readPluginPalette();
  const span = Math.max(0.001, viewEnd - viewStart);
  const midY = cssH * 0.5;
  const maxHalfH = Math.max(4, midY - 2);
  const cols = Math.max(1, Math.min(Math.round(cssW), 1600));
  const stepX = cssW / cols;

  const anySolo = layers.some((l) => Boolean(l.track.mixer?.solo ?? l.track.solo));
  const audible = layers.filter((l) => {
    const muted = Boolean(l.track.mixer?.muted ?? l.track.muted);
    const solo = Boolean(l.track.mixer?.solo ?? l.track.solo);
    return !muted && (!anySolo || solo);
  });
  const activeLayers = audible.length > 0 ? audible : layers;
  const layerCount = activeLayers.length;

  const isStemFocused = Boolean(
    selectedTrackId &&
      selectedTrackId !== 'master' &&
      activeLayers.some((l) => l.track.id === selectedTrackId),
  );

  // Sample per-column positive amplitude & RMS for each active stem
  const layerPeaks: Float32Array[] = [];
  const layerRms: Float32Array[] = [];
  const colTotalPeak = new Float32Array(cols);
  const colTotalRms = new Float32Array(cols);

  for (let li = 0; li < layerCount; li++) {
    const { track, clip, pyramid, sculpt } = activeLayers[li];
    const cStart = Math.max(0, clip.startTime || 0);
    const cDur = Math.max(0.01, clip.duration || pyramid.duration || span);
    const cEnd = cStart + cDur;
    const pyrDur = Math.max(0.01, pyramid.duration || cDur);
    const vol = Math.max(0, Math.min(2, track.mixer?.volume ?? track.volume ?? 1));
    const clipGain = Math.pow(10, (Number.isFinite(clip.gainDb) ? Number(clip.gainDb) : 0) / 20);
    const weight = vol * clipGain * (audible.length === 0 ? 0.3 : 1);

    const { effOffset: baseOffset, startFrac: clipStartFrac, endFrac: clipEndFrac } =
      computeClipWindowFracs(clip, pyrDur);
    const visFrac = Math.max(0.0005, Math.min(1, span / pyrDur));
    const rawLod = selectWaveLod(pyramid, cols, visFrac);
    const lod =
      sculpt && !isIdentityWaveSculpt(sculpt)
        ? sculptWaveLod(rawLod, sculpt, [clipStartFrac, clipEndFrac])
        : rawLod;
    const bins = lod.bins;
    const peaksArr = new Float32Array(cols);
    const rmsArr = new Float32Array(cols);

    if (bins > 0 && weight > 0.001) {
      for (let x = 0; x < cols; x++) {
        const t = viewStart + ((x + 0.5) / cols) * span;
        if (t < cStart || t > cEnd) continue;
        const frac = (baseOffset + (t - cStart)) / pyrDur;
        if (frac < 0 || frac > 1) continue;
        const idx = Math.max(0, Math.min(bins - 1, Math.floor(frac * bins)));
        const maxL = Math.abs(lod.maxsL[idx] || 0);
        const minL = Math.abs(lod.minsL[idx] || 0);
        const maxR = lod.maxsR ? Math.abs(lod.maxsR[idx] || 0) : maxL;
        const minR = lod.minsR ? Math.abs(lod.minsR[idx] || 0) : minL;
        const pk = Math.min(1.5, Math.max(maxL, minL, maxR, minR) * weight);
        const rmL = Math.abs(lod.rmsL[idx] || 0);
        const rmR = lod.rmsR ? Math.abs(lod.rmsR[idx] || 0) : rmL;
        const rm = Math.min(pk, Math.max(rmL, rmR) * weight);
        peaksArr[x] = pk;
        rmsArr[x] = rm;
        colTotalPeak[x] += pk;
        colTotalRms[x] += rm;
      }
    }

    layerPeaks.push(peaksArr);
    layerRms.push(rmsArr);
  }

  let globalMaxPeak = 0.01;
  for (let x = 0; x < cols; x++) {
    if (colTotalPeak[x] > globalMaxPeak) globalMaxPeak = colTotalPeak[x];
  }
  const normScale = maxHalfH / Math.max(0.35, globalMaxPeak * 1.06);

  // Sample Master's own full-mix audio pyramid when unmuted so uncovered spans never black out
  const hasBaseAudio = Boolean(baseLayers && baseLayers.length > 0 && masterVolume > 0.001);
  let masterPeakArr: Float32Array | null = null;
  let masterRmsArr: Float32Array | null = null;
  let masterNormScale = 0;
  let uncoveredCols = 0;
  const hasMutedStems = audible.length < layers.length;

  if (hasBaseAudio && baseLayers) {
    masterPeakArr = new Float32Array(cols);
    masterRmsArr = new Float32Array(cols);
    const vol = Math.max(0, Math.min(2, masterVolume));
    for (const base of baseLayers) {
      const { clip, pyramid, sculpt } = base;
      const cStart = Math.max(0, clip.startTime || 0);
      const cDur = Math.max(0.01, clip.duration || pyramid.duration || span);
      const cEnd = cStart + cDur;
      const pyrDur = Math.max(0.01, pyramid.duration || cDur);
      const clipGain = Math.pow(10, (Number.isFinite(clip.gainDb) ? Number(clip.gainDb) : 0) / 20);
      const weight = vol * clipGain;
      const { effOffset: baseOffset, startFrac: clipStartFrac, endFrac: clipEndFrac } =
        computeClipWindowFracs(clip, pyrDur);
      const visFrac = Math.max(0.0005, Math.min(1, span / pyrDur));
      const rawLod = selectWaveLod(pyramid, cols, visFrac);
      const lod =
        sculpt && !isIdentityWaveSculpt(sculpt)
          ? sculptWaveLod(rawLod, sculpt, [clipStartFrac, clipEndFrac])
          : rawLod;
      const bins = lod.bins;
      if (bins <= 0 || weight <= 0.001) continue;
      for (let x = 0; x < cols; x++) {
        const t = viewStart + ((x + 0.5) / cols) * span;
        if (t < cStart || t > cEnd) continue;
        const frac = (baseOffset + (t - cStart)) / pyrDur;
        if (frac < 0 || frac > 1) continue;
        const idx = Math.max(0, Math.min(bins - 1, Math.floor(frac * bins)));
        const maxL = Math.abs(lod.maxsL[idx] || 0);
        const minL = Math.abs(lod.minsL[idx] || 0);
        const maxR = lod.maxsR ? Math.abs(lod.maxsR[idx] || 0) : maxL;
        const minR = lod.minsR ? Math.abs(lod.minsR[idx] || 0) : minL;
        const pk = Math.min(1.5, Math.max(maxL, minL, maxR, minR) * weight);
        const rmL = Math.abs(lod.rmsL[idx] || 0);
        const rmR = lod.rmsR ? Math.abs(lod.rmsR[idx] || 0) : rmL;
        const rm = Math.min(pk, Math.max(rmL, rmR) * weight);
        if (pk > masterPeakArr[x]) masterPeakArr[x] = pk;
        if (rm > masterRmsArr[x]) masterRmsArr[x] = rm;
      }
    }
    let masterMaxPeak = 0.01;
    for (let x = 0; x < cols; x++) {
      if (masterPeakArr[x] > masterMaxPeak) masterMaxPeak = masterPeakArr[x];
      if (colTotalPeak[x] < 0.002 && masterPeakArr[x] >= 0.002) uncoveredCols++;
    }
    masterNormScale = maxHalfH / Math.max(0.35, masterMaxPeak * 1.06);
  }

  ctx.save();

  // Subtle center horizon line
  ctx.strokeStyle = colorAlpha(palette.ink, 0.14);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(cssW, midY);
  ctx.stroke();

  const barW = Math.max(1, stepX + 0.35);

  // Paint Master full-mix base envelope across uncovered slices (and softly underneath when stems are muted)
  if (masterPeakArr && masterRmsArr && masterNormScale > 0) {
    const resolvedBase = baseColor || palette.primary;
    const resolvedRms = baseRmsColor || resolvedBase;
    const showUnderlayOnCovered = hasMutedStems || uncoveredCols > cols * 0.1;

    const fullOuter = colorAlpha(resolvedBase, 0.56);
    const fullInner = colorAlpha(resolvedRms, 0.88);
    const softOuter = colorAlpha(resolvedBase, 0.24);
    const softInner = colorAlpha(resolvedRms, 0.34);

    for (let x = 0; x < cols; x++) {
      const mPk = masterPeakArr[x];
      if (mPk <= 0.0005) continue;
      const isCovered = colTotalPeak[x] >= 0.002;
      if (isCovered && !showUnderlayOnCovered) continue;
      const px = x * stepX;
      const hPk = mPk * masterNormScale;
      if (hPk >= 0.35) {
        ctx.fillStyle = isCovered ? softOuter : fullOuter;
        ctx.fillRect(px, midY - hPk, barW, hPk * 2);
      }
      const hRm = masterRmsArr[x] * masterNormScale * 0.72;
      if (hRm >= 0.35) {
        ctx.fillStyle = isCovered ? softInner : fullInner;
        ctx.fillRect(px, midY - hRm, barW, hRm * 2);
      }
    }
  }

  // Draw proportional stacked bands symmetrically above and below center
  const basePeakH = new Float32Array(cols);
  const baseRmsH = new Float32Array(cols);

  for (let li = 0; li < layerCount; li++) {
    const layer = activeLayers[li];
    const isThisFocused = isStemFocused && layer.track.id === selectedTrackId;
    const pkArr = layerPeaks[li];
    const rmArr = layerRms[li];

    const outerAlpha = isStemFocused ? (isThisFocused ? 0.92 : 0.34) : 0.62;
    const innerAlpha = isStemFocused ? (isThisFocused ? 1.0 : 0.44) : 0.88;
    const outerFill = colorAlpha(layer.color, outerAlpha);
    const innerFill = colorAlpha(layer.color, innerAlpha);

    ctx.fillStyle = outerFill;
    for (let x = 0; x < cols; x++) {
      const h = pkArr[x] * normScale;
      if (h < 0.35) continue;
      const yOff = basePeakH[x];
      const px = x * stepX;
      ctx.fillRect(px, midY - yOff - h, barW, h);
      ctx.fillRect(px, midY + yOff, barW, h);
      basePeakH[x] = yOff + h;
    }

    ctx.fillStyle = innerFill;
    for (let x = 0; x < cols; x++) {
      const h = rmArr[x] * normScale * 0.72;
      if (h < 0.35) continue;
      const yOff = baseRmsH[x];
      const px = x * stepX;
      ctx.fillRect(px, midY - yOff - h, barW, h);
      ctx.fillRect(px, midY + yOff, barW, h);
      baseRmsH[x] = yOff + h;
    }
  }

  ctx.restore();
}

export function drawPositionedClip(params: {
  ctx: CanvasRenderingContext2D;
  clip: DAWClip;
  pyramid: WavePyramid | null;
  cssW: number;
  cssH: number;
  viewStart: number;
  viewEnd: number;
  color: string;
  rmsColor: string;
  stereoSplit: boolean;
  spectralMode: SpectralMode;
  drawWaveContent: boolean;
  isMultiClip: boolean;
  isHovered: boolean;
  slipDeltaSec?: number;
  activeMarkerId?: string | null;
  activeFadeSide?: 'in' | 'out' | null;
  activeGainEnvIndex?: number | null;
  sculpt?: WaveSculptState;
}): void {
  const {
    ctx,
    clip,
    pyramid,
    cssW,
    cssH,
    viewStart,
    viewEnd,
    color,
    rmsColor,
    stereoSplit,
    spectralMode,
    drawWaveContent,
    isMultiClip,
    isHovered,
    slipDeltaSec = 0,
    activeMarkerId = null,
    activeFadeSide = null,
    activeGainEnvIndex = null,
    sculpt,
  } = params;

  const span = Math.max(0.001, viewEnd - viewStart);
  const cStart = Math.max(0, clip.startTime || 0);
  const cDur = Math.max(0.01, clip.duration || 0.01);
  const cEnd = cStart + cDur;
  if (cEnd <= viewStart || cStart >= viewEnd) return;

  const palette = readPluginPalette();
  const rawX0 = ((cStart - viewStart) / span) * cssW;
  const rawX1 = ((cEnd - viewStart) / span) * cssW;
  const x0 = Math.max(0, rawX0);
  const x1 = Math.min(cssW, rawX1);
  const drawW = Math.max(1, x1 - x0);

  const visStartInClip = Math.max(0, viewStart - cStart);
  const visEndInClip = Math.min(cDur, viewEnd - cStart);

  const gainDb = Number.isFinite(clip.gainDb) ? Number(clip.gainDb) : 0;
  const gainLinear = Math.pow(10, gainDb / 20);
  const clipAlpha = clip.muted ? 0.35 : 1;

  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, 0, drawW, cssH);
  ctx.clip();

  if (drawWaveContent) {
    if (isMultiClip) {
      ctx.fillStyle = isHovered ? colorAlpha(palette.surface2, 0.92) : colorAlpha(palette.surface1, 0.85);
      ctx.fillRect(x0, 0, drawW, cssH);
    }

    if (pyramid) {
      const pyrDur = pyramid.duration > 0 ? pyramid.duration : cDur;
      const { effOffset: baseOffset, startFrac: clipStartFrac, endFrac: clipEndFrac } =
        computeClipWindowFracs(clip, pyrDur);
      const effOffset = Math.max(0, baseOffset + slipDeltaSec);
      const startFrac = Math.max(0, Math.min(0.999, (effOffset + visStartInClip) / Math.max(0.01, pyrDur)));
      const endFrac = Math.max(startFrac + 0.0005, Math.min(1, (effOffset + visEndInClip) / Math.max(0.01, pyrDur)));
      const visFrac = endFrac - startFrac;

      if (spectralMode === 'spec' || spectralMode === 'blend') {
        const spec =
          pyramid.spectrogram ??
          getSpectrogram(clipSpectrogramKey(clip)) ??
          getSpectrogram(pyramid.id);
        if (spec) {
          pyramid.spectrogram = spec;
          ctx.save();
          ctx.translate(x0, 0);
          renderSpectrogramCanvas2D(
            ctx,
            spec,
            drawW,
            cssH,
            startFrac,
            endFrac,
            (spectralMode === 'spec' ? 0.96 : 0.72) * clipAlpha,
          );
          ctx.restore();
        }
      }

      const rawLod = selectWaveLod(pyramid, drawW, visFrac);
      const sculptWinStart =
        slipDeltaSec === 0
          ? clipStartFrac
          : Math.max(0, Math.min(0.999, effOffset / Math.max(0.01, pyrDur)));
      const sculptWinEnd =
        slipDeltaSec === 0
          ? clipEndFrac
          : Math.max(sculptWinStart + 0.0005, Math.min(1, (effOffset + cDur) / Math.max(0.01, pyrDur)));
      const lod =
        sculpt && !isIdentityWaveSculpt(sculpt)
          ? sculptWaveLod(rawLod, sculpt, [sculptWinStart, sculptWinEnd])
          : rawLod;
      const hasStereoR = Boolean(lod.minsR && lod.maxsR && lod.rmsR);
      const splitStereo = stereoSplit && cssH >= 132 && hasStereoR && spectralMode !== 'spec';
      const waveAlpha = (spectralMode === 'spec' ? 0.24 : spectralMode === 'blend' ? 0.78 : 0.92) * clipAlpha;
      const centerLine = colorAlpha(palette.ink, 0.08);

      if (splitStereo) {
        const half = cssH * 0.5;
        drawChannelSegment(ctx, lod.minsL, lod.maxsL, lod.rmsL, x0, drawW, 0, half, startFrac, endFrac, color, rmsColor, gainLinear, waveAlpha, centerLine);
        drawChannelSegment(ctx, lod.minsR!, lod.maxsR!, lod.rmsR!, x0, drawW, half, half, startFrac, endFrac, color, rmsColor, gainLinear, waveAlpha, centerLine);
        ctx.strokeStyle = colorAlpha(palette.ink, 0.06);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x0, half);
        ctx.lineTo(x0 + drawW, half);
        ctx.stroke();
        if (x0 < 24) {
          ctx.fillStyle = colorAlpha(palette.ink, 0.45);
          ctx.font = '10px "Courier New", monospace';
          ctx.fillText('L', x0 + 6, 12);
          ctx.fillText('R', x0 + 6, half + 12);
        }
      } else {
        drawChannelSegment(
          ctx,
          lod.minsL,
          lod.maxsL,
          lod.rmsL,
          x0,
          drawW,
          0,
          cssH,
          startFrac,
          endFrac,
          color,
          rmsColor,
          gainLinear,
          waveAlpha,
          centerLine,
          hasStereoR ? lod.minsR : undefined,
          hasStereoR ? lod.maxsR : undefined,
          hasStereoR ? lod.rmsR : undefined,
        );
      }
    }
  }

  // Logarithmic frequency Y-axis (20k..20 Hz) whenever spectrogram is visible
  if (spectralMode !== 'wave' && x0 <= 2) {
    drawSpectralFreqAxis(ctx, cssW, cssH);
  }

  // Single-source S-curve Fade-In / Fade-Out curves
  drawClipSCurveFades(ctx, clip, cssW, cssH, viewStart, viewEnd, activeFadeSide);

  // Multi-point Pre-FX Clip Gain Envelope (or subtle unity/gain line when no envelope points exist)
  if (clip.gainEnvelope && clip.gainEnvelope.length > 0 && cssH >= 28 && drawW >= 24) {
    drawClipGainEnvelope(ctx, clip, clip.gainEnvelope, cssW, cssH, viewStart, viewEnd, activeGainEnvIndex);
  } else if ((isHovered || Math.abs(gainDb) >= 0.1) && cssH >= 34 && drawW >= 32) {
    const gainY = clipGainDbToY(gainDb, cssH);
    ctx.strokeStyle = Math.abs(gainDb) >= 0.1 ? colorAlpha(palette.accent, 0.72) : colorAlpha(palette.ink, 0.28);
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(x0 + 2, gainY);
    ctx.lineTo(x1 - 2, gainY);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Warp marker pins on this clip
  if (clip.warpMarkers && clip.warpMarkers.length > 0) {
    drawClipWarpPins(ctx, clip.warpMarkers, cssW, cssH, viewStart, viewEnd, activeMarkerId);
  }

  // Multi-clip boundary frame & name badge
  if (isMultiClip) {
    ctx.strokeStyle = isHovered ? color : colorAlpha(palette.ink, 0.22);
    ctx.lineWidth = isHovered ? 1.5 : 1;
    ctx.strokeRect(x0 + 0.5, 0.5, Math.max(1, drawW - 1), Math.max(1, cssH - 1));

    if (drawW >= 54 && cssH >= 32) {
      ctx.fillStyle = colorAlpha(palette.surface0, 0.78);
      const badgeText =
        Math.abs(slipDeltaSec) > 0.005
          ? `SLIP ${slipDeltaSec > 0 ? '+' : ''}${slipDeltaSec.toFixed(2)}s`
          : Math.abs(gainDb) >= 0.1
            ? `${clip.name} · ${formatClipGainDb(gainDb)}`
            : clip.name;
      ctx.font = 'bold 10px "Courier New", monospace';
      const maxChars = Math.max(4, Math.floor((drawW - 28) / 6.2));
      const trimmed = badgeText.length > maxChars ? `${badgeText.slice(0, maxChars - 1)}…` : badgeText;
      const bw = Math.min(drawW - 16, ctx.measureText(trimmed).width + 8);
      ctx.fillRect(x0 + 12, 2, bw, 13);
      ctx.fillStyle = isHovered ? color : palette.inkDim;
      ctx.fillText(trimmed, x0 + 16, 11.5);
    }
  } else if (Math.abs(slipDeltaSec) > 0.005) {
    ctx.fillStyle = colorAlpha(palette.surface0, 0.88);
    ctx.font = 'bold 10px "Courier New", monospace';
    const label = `SLIP ${slipDeltaSec > 0 ? '+' : ''}${slipDeltaSec.toFixed(2)}s`;
    const bw = ctx.measureText(label).width + 10;
    ctx.fillRect(x0 + 14, 4, bw, 14);
    ctx.fillStyle = palette.accent;
    ctx.fillText(label, x0 + 19, 14);
  }

  ctx.restore();
}

export function drawClipWarpPins(
  ctx: CanvasRenderingContext2D,
  markers: readonly WarpMarker[],
  cssW: number,
  cssH: number,
  viewStart: number,
  viewEnd: number,
  activeMarkerId: string | null,
): void {
  const palette = readPluginPalette();
  const span = Math.max(0.001, viewEnd - viewStart);
  ctx.save();
  for (const marker of markers) {
    const mx = ((marker.timelineSec - viewStart) / span) * cssW;
    if (mx < -8 || mx > cssW + 8) continue;
    const isActive = marker.id === activeMarkerId;
    ctx.strokeStyle = isActive ? palette.accent : colorAlpha(palette.amber, 0.85);
    ctx.lineWidth = isActive ? 1.5 : 1;
    ctx.setLineDash([3, 2]);
    ctx.beginPath();
    ctx.moveTo(mx, 9);
    ctx.lineTo(mx, cssH);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = isActive ? palette.accent : palette.amber;
    ctx.beginPath();
    ctx.moveTo(mx - 5, 0);
    ctx.lineTo(mx + 5, 0);
    ctx.lineTo(mx, 9);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

export function drawSpectralOverlay(
  ctx: CanvasRenderingContext2D,
  draft: SpectralDraft,
  cssW: number,
  cssH: number,
  viewStart: number,
  viewEnd: number,
): void {
  const palette = readPluginPalette();
  const span = Math.max(0.001, viewEnd - viewStart);
  const secToX = (sec: number) => ((sec - viewStart) / span) * cssW;

  ctx.save();

  if ((draft.tool === 'box' || draft.tool === 'heal') && draft.box) {
    const x0 = secToX(draft.box.startSec);
    const x1 = secToX(draft.box.endSec);
    const y0 = hzToYRatio(draft.box.highHz) * cssH;
    const y1 = hzToYRatio(draft.box.lowHz) * cssH;
    const isHeal = draft.tool === 'heal';
    ctx.fillStyle = isHeal ? colorAlpha(palette.emerald, 0.2) : colorAlpha(palette.accent, 0.18);
    ctx.fillRect(x0, y0, Math.max(2, x1 - x0), Math.max(4, y1 - y0));
    ctx.strokeStyle = isHeal ? palette.emerald : palette.accent;
    ctx.lineWidth = 1.5;
    if (isHeal) ctx.setLineDash([4, 3]);
    ctx.strokeRect(x0, y0, Math.max(2, x1 - x0), Math.max(4, y1 - y0));
    ctx.setLineDash([]);
  } else if (draft.tool === 'brush' && draft.brushStrokes && draft.brushStrokes.length > 0) {
    ctx.fillStyle = colorAlpha(palette.secondary, 0.28);
    ctx.strokeStyle = colorAlpha(palette.accent, 0.72);
    ctx.lineWidth = 1;
    for (const s of draft.brushStrokes) {
      const cx = secToX(s.timeSec);
      const cy = hzToYRatio(s.freqHz) * cssH;
      const rx = Math.max(4, (s.radiusSec / span) * cssW);
      const ry = Math.max(
        4,
        Math.abs(hzToYRatio(Math.max(SPEC_MIN_HZ, s.freqHz - s.radiusHz)) - hzToYRatio(Math.min(SPEC_MAX_HZ, s.freqHz + s.radiusHz))) *
          cssH *
          0.5,
      );
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  } else if (draft.tool === 'lasso' && draft.lassoPoints && draft.lassoPoints.length >= 2) {
    ctx.beginPath();
    draft.lassoPoints.forEach((pt, i) => {
      const x = secToX(pt.timeSec);
      const y = hzToYRatio(pt.freqHz) * cssH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    if (draft.lassoPoints.length >= 3) {
      ctx.closePath();
      ctx.fillStyle = colorAlpha(palette.secondary, 0.22);
      ctx.fill();
    }
    ctx.strokeStyle = palette.secondary;
    ctx.lineWidth = 1.6;
    ctx.stroke();
  } else if (draft.tool === 'comb' && draft.comb) {
    const x0 = secToX(draft.comb.startSec);
    const x1 = secToX(draft.comb.endSec);
    const w = Math.max(4, x1 - x0);
    ctx.fillStyle = colorAlpha(palette.amber, 0.08);
    ctx.fillRect(x0, 0, w, cssH);
    ctx.strokeStyle = colorAlpha(palette.amber, 0.45);
    ctx.lineWidth = 1;
    ctx.strokeRect(x0, 0, w, cssH);

    const harmonics = Math.max(1, Math.min(12, draft.comb.harmonics || 8));
    for (let h = 1; h <= harmonics; h++) {
      const freq = draft.comb.fundamentalHz * h;
      if (freq > SPEC_MAX_HZ) break;
      const y = hzToYRatio(freq) * cssH;
      ctx.strokeStyle = h === 1 ? palette.amber : colorAlpha(palette.amber, 0.72);
      ctx.lineWidth = h === 1 ? 2 : 1.25;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();
    }
  }

  ctx.restore();
}

export interface BezierMidpointHandle {
  pointId: string;
  x: number;
  y: number;
  y0: number;
  y1: number;
  curve: number;
}

export function computeBezierMidpointHandles(
  lane: AutomationLane,
  cssW: number,
  cssH: number,
  viewStart: number,
  viewEnd: number,
): BezierMidpointHandle[] {
  const pts = [...lane.points].sort((a, b) => a.time - b.time);
  if (pts.length < 2 || cssW <= 0 || cssH <= 0) return [];
  const span = Math.max(0.001, viewEnd - viewStart);
  const trim = lane.trimOffset || 0;
  const valToY = (v: number) => {
    const eff = Math.max(0, Math.min(1, v + trim));
    return cssH - 10 - eff * (cssH - 20);
  };
  const timeToX = (t: number) => ((t - viewStart) / span) * cssW;

  const handles: BezierMidpointHandle[] = [];
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const x0 = timeToX(prev.time);
    const x1 = timeToX(curr.time);
    if (x1 - x0 < 18) continue;
    const y0 = valToY(prev.value);
    const y1 = valToY(curr.value);
    const curve = prev.curve ?? 0;
    const midX = (x0 + x1) * 0.5;
    if (midX < -6 || midX > cssW + 6) continue;
    const midY = (y0 + y1) * 0.5 - curve * (cssH * 0.125);
    handles.push({ pointId: prev.id, x: midX, y: midY, y0, y1, curve });
  }
  return handles;
}

export function drawBezierMidpointHandles(
  ctx: CanvasRenderingContext2D,
  lane: AutomationLane,
  cssW: number,
  cssH: number,
  viewStart: number,
  viewEnd: number,
  activePointId: string | null,
): void {
  const handles = computeBezierMidpointHandles(lane, cssW, cssH, viewStart, viewEnd);
  if (handles.length === 0) return;
  const palette = readPluginPalette();
  ctx.save();
  for (const h of handles) {
    const isActive = h.pointId === activePointId;
    const r = isActive ? 5 : 4;
    ctx.fillStyle = isActive ? palette.accent : palette.surface1;
    ctx.strokeStyle = isActive ? palette.accent : Math.abs(h.curve) > 0.02 ? palette.primary : palette.amber;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(h.x, h.y - r);
    ctx.lineTo(h.x + r, h.y);
    ctx.lineTo(h.x, h.y + r);
    ctx.lineTo(h.x - r, h.y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

let phaseLockedGroupTrackIds: string[] = [];

export function setPhaseLockedGroupIds(ids: readonly string[]): void {
  phaseLockedGroupTrackIds = [...ids];
}

export function getPhaseLockedGroupIds(): readonly string[] {
  return phaseLockedGroupTrackIds;
}
