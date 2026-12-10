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