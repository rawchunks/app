import {
  isIdentityWaveSculpt,
  mergeIntervals,
  type DAWClip,
  type DAWTrack,
  type WaveSculptState,
} from '../types';
import { computeAutoCrossfades } from '../clips';
import { masterArrangement } from '../takes';
import { decodeAudioBuffer, encodeWavBlob } from '../../audio/decode';
import {
  abortBackgroundAudioFetches,
  clearMemoryAudioCaches,
  fetchAudioArrayBuffer,
  getCachedDecodedAudioBuffer,
  getDecodedAudioBuffer,
  setCachedDecodedAudioBuffer,
} from '../../audio/fetch';
import { computeMakeupGain, resolveOffset } from '../../audio/measure';
import {
  applyWaveSculptToAudioBuffer,
  canUseNativeWasmSculpt,
  composeWaveSculpts,
  getTrackOwnSculpt,
  type SculptClipWindow,
} from '../../audio/sculpt';
import { stretchAudioBuffer } from '../stretch';
import { createStereoAudioBuffer } from '../logger';
import { opfsStore } from '../worker/pool';
import { shiftGainEnvelopeForSegment, type ClipPlacement } from '../host';
import type { EngineContext, SessionState } from './context';
import { resolveAudibleTracks, type AuditionFilter, type TrackAudioNodes, type TrackGraph } from './graph';

export interface ClipLoadEntry {
  trackId: string;
  clipId: string;
  url: string;
  startTime: number;
  offset: number;
  duration?: number;
  signature: string;
  sculpt?: WaveSculptState;
  sculptMode?: 'flat' | 'wasm' | 'js';
  sculptedBuffer?: AudioBuffer;
  sculptedWindowKey?: string;
  reversed?: boolean;
  loaded: boolean;
  promise: Promise<void>;
}

export function reverseAudioBuffer(source: AudioBuffer): AudioBuffer {
  const frames = source.length;
  const sr = Math.max(8000, Math.round(source.sampleRate || 48000));
  const ch0 = source.getChannelData(0);
  const ch1 = source.numberOfChannels > 1 ? source.getChannelData(1) : ch0;
  const revL = new Float32Array(frames);
  const revR = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const srcIdx = frames - 1 - i;
    revL[i] = ch0[srcIdx] ?? 0;
    revR[i] = ch1[srcIdx] ?? 0;
  }
  return createStereoAudioBuffer(revL, revR, sr);
}

export function computeReversedOffset(
  bufferDuration: number,
  rawOffset: number,
  clipDuration: number,
): number {
  if (!(bufferDuration > 0)) return 0;
  const baseOff = resolveOffset(bufferDuration, rawOffset);
  const sliceEnd = Math.min(bufferDuration, baseOff + Math.max(0, clipDuration));
  return Math.max(0, Math.min(bufferDuration, bufferDuration - sliceEnd));
}

export interface ClipControllerHooks {
  init: () => Promise<void>;
  loadClip: (
    trackId: string,
    clipId: string,
    url: string,
    startTime: number,
    offset?: number,
    duration?: number,
  ) => Promise<void>;
  getAuditionFilter: () => AuditionFilter;
  updateTrackMixer: (trackId: string, volumeOrMixer?: any) => void;
  updateTrackFx: (trackId: string, fx: any) => void;
  scheduleTrack: (track: DAWTrack) => void;
  disposeTrack: (trackId: string) => void;
}

export function getExtendClips(
  state: Pick<SessionState, 'tracks' | 'takes'>,
  includeTrackIds?: Set<string>,
): { startTime: number; duration: number }[] {
  return state.tracks
    .filter(
      (track) =>
        track.activeTakeId &&
        !track.muted &&
        track.mounted !== false &&
        (!includeTrackIds || includeTrackIds.has(track.id)) &&
        (state.takes ?? []).some((t) => t.id === track.activeTakeId && t.task === 'extend'),
    )
    .flatMap((track) => track.clips.map((clip) => ({ startTime: clip.startTime, duration: clip.duration })));
}

export function subtractRegionsFromPlacement(
  p: ClipPlacement,
  regions: { start: number; end: number }[],
): ClipPlacement[] {
  const pStart = p.startSec;
  const pEnd = p.startSec + p.durationSec;
  if (!(pEnd > pStart + 0.001) || regions.length === 0) return [p];
  let pieces: Array<{ start: number; end: number }> = [{ start: pStart, end: pEnd }];
  for (const r of regions) {
    if (r.end <= pStart + 0.001 || r.start >= pEnd - 0.001) continue;
    pieces = pieces.flatMap((seg) => {
      if (seg.end <= r.start + 0.001 || seg.start >= r.end - 0.001) return [seg];
      const out: Array<{ start: number; end: number }> = [];
      if (seg.start < r.start - 0.001) out.push({ start: seg.start, end: r.start });
      if (seg.end > r.end + 0.001) out.push({ start: r.end, end: seg.end });
      return out;
    });
  }
  return pieces.map((seg) => {
    const shiftSec = Math.max(0, seg.start - pStart);
    const nextEnvShiftSec = (p.envShiftSec ?? 0) + shiftSec;
    const shiftedEnvelope =
      p.gainEnvelope && p.gainEnvelope.length > 0
        ? shiftGainEnvelopeForSegment(p.gainEnvelope, shiftSec)
        : p.gainEnvelope;
    return {
      ...p,
      startSec: seg.start,
      offsetSec: p.offsetSec + shiftSec,
      durationSec: seg.end - seg.start,
      ...(nextEnvShiftSec > 1e-6 ? { envShiftSec: nextEnvShiftSec } : {}),
      ...(shiftedEnvelope !== undefined ? { gainEnvelope: shiftedEnvelope } : {}),
    };
  });
}

interface PendingUploadEntry {
  trackId: string;
  clipId: string;
  url: string;
  buffer: AudioBuffer;
  startTime: number;
  offset: number;
  duration?: number;
}

export class ClipController {
  public loading = new Map<string, Promise<void>>();
  public preloadingClips = new Map<string, Promise<void>>();
  private preloadingClipUrls = new Map<string, string>();
  private urlUpgrades = new Map<string, string>();
  public clipLoads = new Map<string, ClipLoadEntry>();
  private pendingUploadBuffers = new Map<string, PendingUploadEntry>();
  public lastSyncedClipSig = new Map<string, string>();
  public lastSyncedFxSig = new Map<string, string>();
  public lastSyncedMixerSig = new Map<string, string>();
  public lastSyncedSculptSig = new Map<string, string>();
  public sculptTimers = new Map<string, ReturnType<typeof setTimeout>>();
  public sculptDirtyRanges = new Map<string, [number, number] | null>();
  public lastMasterSegmentsKey = '';
  private lastMasterPlacementCount = 0;
  private preloadInFlight: Promise<void> | null = null;
  private preloadAgain = false;

  constructor(
    private readonly ctx: EngineContext,
    private readonly graph: TrackGraph,
    private readonly hooks: ClipControllerHooks,
  ) {}

  /**
   * Streams a large local OPFS audio asset in chunks via `opfsStore.openVirtualSampleStream`
   * without forcing a monolithic single-message `get()`, decodes, caches, and attaches it to the track.
   */
  public async streamOpfsClipToHost(
    trackId: string,
    clipId: string,
    opfsKey: string,
    chunkBytes = 262_144,
  ): Promise<AudioBuffer | null> {
    const stream = opfsStore.openVirtualSampleStream(opfsKey, chunkBytes);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const part = await stream.readNext(chunkBytes);
      if (!part || part.byteLength === 0) break;
      chunks.push(part);
      total += part.byteLength;
    }
    if (total === 0) return null;
    const assembled = new Uint8Array(total);
    let cursor = 0;
    for (const part of chunks) {
      assembled.set(part, cursor);
      cursor += part.byteLength;
    }
    const decoded = await decodeAudioBuffer(assembled.buffer);
    const opfsUrl = `opfs://${opfsKey}`;
    setCachedDecodedAudioBuffer(opfsUrl, decoded);
    const track = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
    const existing = track?.clips.find((c) => c.id === clipId);
    this.attachClipPlayer(
      trackId,
      clipId,
      decoded,
      existing?.startTime ?? 0,
      existing?.offset ?? 0,
      existing?.duration ?? decoded.duration,
    );
    return decoded;
  }

  public getClipAudioBuffer(trackId: string, clipId: string): AudioBuffer | undefined {
    const entry = this.clipLoads.get(`${trackId}:${clipId}`);
    if (entry) {
      const hit = getCachedDecodedAudioBuffer(entry.url);
      if (hit) return hit;
    }
    const track = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
    const clip = track?.clips.find((c) => c.id === clipId);
    if (clip?.buffer) return clip.buffer;
    if (clip?.url) return getCachedDecodedAudioBuffer(clip.url) ?? undefined;
    return undefined;
  }

  private revokeBlobUrlIfUnused(url: string | undefined): void {
    if (!url || !url.startsWith('blob:')) return;
    if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
    for (const entry of this.clipLoads.values()) {
      if (entry.url === url) return;
    }
    for (const pending of this.pendingUploadBuffers.values()) {
      if (pending.url === url) return;
    }
    const state = this.ctx.session.getState() as SessionState & {
      past?: Array<{ tracks?: DAWTrack[]; localTakes?: Array<{ url?: string; audio_url?: string }> }>;
      future?: Array<{ tracks?: DAWTrack[]; localTakes?: Array<{ url?: string; audio_url?: string }> }>;
    };
    const trackRefsUrl = (t: DAWTrack): boolean => {
      if (t.originalUrl === url) return true;
      for (const c of t.clips ?? []) {
        if (c.url === url) return true;
      }
      for (const c of t.frozen?.clips ?? []) {
        if (c.url === url) return true;
      }
      for (const lane of t.takeLanes ?? []) {
        if (lane.sourceUrl === url) return true;
        for (const c of lane.sourceClips ?? []) {
          if (c.url === url) return true;
        }
      }
      return false;
    };
    for (const t of state.tracks ?? []) {
      if (trackRefsUrl(t)) return;
    }
    for (const tk of state.takes ?? []) {
      if (tk.url === url || (tk as { audio_url?: string }).audio_url === url) return;
    }
    for (const snap of [...(state.past ?? []), ...(state.future ?? [])]) {
      for (const t of snap.tracks ?? []) {
        if (trackRefsUrl(t)) return;
      }
      for (const tk of snap.localTakes ?? []) {
        if (tk.url === url || tk.audio_url === url) return;
      }
    }
    URL.revokeObjectURL(url);
  }

  private hasHostPlacement(trackId: string, clipId: string, muted?: boolean): boolean {
    if (trackId === 'master' || muted || !this.ctx.host.hasWorklet) return true;
    return typeof this.ctx.host.hasTrackPlacement === 'function'
      ? this.ctx.host.hasTrackPlacement(trackId, clipId)
      : true;
  }

  /**
   * Commits an edited or newly recorded `AudioBuffer` directly onto a track clip:
   * encodes to WAV blob URL, caches decoded PCM, uploads immediately to WASM, and updates placements.
   */
  public async applyAudioBufferToClip(
    trackId: string,
    clipId: string,
    buffer: AudioBuffer,
    explicitStartTime?: number,
  ): Promise<{ url: string; duration: number; clipId: string; wavBlob: Blob }> {
    const channels: Float32Array[] = [];
    const numCh = Math.max(1, Math.min(2, buffer.numberOfChannels || 1));
    for (let c = 0; c < numCh; c++) {
      channels.push(buffer.getChannelData(c));
    }
    const sr = buffer.sampleRate || this.ctx.host.sampleRate || 48000;
    const frames = buffer.length;
    const duration = frames > 0 ? frames / sr : buffer.duration || 0;
    const wavBlob = encodeWavBlob(channels, sr, frames, false);
    const url =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(wavBlob)
        : `clip://local/${trackId}/${clipId}/${Date.now().toString(36)}`;

    setCachedDecodedAudioBuffer(url, buffer);

    const state = this.ctx.session.getState();
    const track = state.tracks.find((t) => t.id === trackId);
    const existingClip = track?.clips.find((c) => c.id === clipId);
    const key = `${trackId}:${clipId}`;
    const prevLoadUrl = this.clipLoads.get(key)?.url;
    const startTime =
      explicitStartTime !== undefined && Number.isFinite(explicitStartTime)
        ? Math.max(0, explicitStartTime)
        : (existingClip?.startTime ?? 0);
    const offset = 0;
    const effectiveDur = Math.max(0.02, duration);

    this.clipLoads.set(key, {
      trackId,
      clipId,
      url,
      startTime,
      offset,
      duration: effectiveDur,
      signature: JSON.stringify([url, startTime, offset, effectiveDur]),
      loaded: true,
      promise: Promise.resolve(),
    });
    if (prevLoadUrl && prevLoadUrl !== url) {
      this.revokeBlobUrlIfUnused(prevLoadUrl);
    }
    this.lastSyncedClipSig.delete(trackId);
    this.attachClipPlayer(trackId, clipId, buffer, startTime, offset, effectiveDur);

    return { url, duration: effectiveDur, clipId, wavBlob };
  }

  /**
   * Non-destructive polyphonic clip time-stretching powered by Signalsmith Stretch MIT WASM.
   * Strictly decouples time ratio (0.25x..4.0x) from pitch shifting; always re-stretches from the
   * pristine original decoded clip buffer so repeated changes never compound artifacts.
   */
  public async applyTrackTimeStretch(trackId: string, timeRatio: number): Promise<void> {
    const clampedRatio = Math.max(0.25, Math.min(4.0, Number(timeRatio) || 1.0));
    const state = this.ctx.session.getState();
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track || track.clips.length === 0) return;

    for (const clip of track.clips) {
      const key = `${trackId}:${clip.id}`;
      const entry = this.clipLoads.get(key);
      const url = entry?.url || clip.url;
      if (!url) continue;
      const original = getCachedDecodedAudioBuffer(url);
      if (!original) continue;

      const stretched =
        Math.abs(clampedRatio - 1.0) < 1e-3
          ? original
          : await stretchAudioBuffer(original, { timeRatio: clampedRatio, semitones: 0 });

      const newDuration = Math.max(0.05, (clip.duration || original.duration) * clampedRatio);
      const newOffset = Math.max(0, (clip.offset || 0) * clampedRatio);
      const sig = `${url}|stretch:${clampedRatio.toFixed(3)}|${stretched.sampleRate}|${stretched.length}`;
      this.ctx.host.uploadClip(key, url, stretched, sig);

      const nodes = this.graph.getOrCreateTrackNodes(trackId);
      nodes.players.set(clip.id, {
        clipId: clip.id,
        url,
        loaded: true,
        startTime: clip.startTime,
        offset: Math.min(newOffset, Math.max(0, stretched.duration - 0.05)),
        duration: Math.min(newDuration, stretched.duration),
        disposed: false,
      });
    }
    this.syncPlacementsToHost(trackId);
  }

  public getEffectiveClipSculpt(trackId: string, clipId: string): WaveSculptState | undefined {
    const state = this.ctx.session.getState();
    if (state.abCompareOriginal) return undefined;
    const tracks = state.tracks;
    const track = tracks.find((t) => t.id === trackId);
    const clip = track?.clips?.find((c) => c.id === clipId);
    const ownSculpt =
      clip?.sculpt && !isIdentityWaveSculpt(clip.sculpt)
        ? clip.sculpt
        : track?.sculpt && !isIdentityWaveSculpt(track.sculpt)
          ? track.sculpt
          : undefined;
    if (trackId === 'master') {
      let composedMaster: WaveSculptState | undefined = ownSculpt;
      for (const edit of state.sectionEdits) {
        if (edit.sculpt && !isIdentityWaveSculpt(edit.sculpt)) {
          composedMaster = composeWaveSculpts(composedMaster, edit.sculpt);
        }
      }
      return composedMaster && !isIdentityWaveSculpt(composedMaster) ? composedMaster : undefined;
    }
    const masterTrack = tracks.find((t) => t.id === 'master');
    const masterSculpt = getTrackOwnSculpt(masterTrack);
    const composed = composeWaveSculpts(masterSculpt, ownSculpt);
    return composed && !isIdentityWaveSculpt(composed) ? composed : undefined;
  }

  private getMasterReferenceBuffer(): AudioBuffer | undefined {
    const masterEntry = this.clipLoads.get('master:clip-master');
    if (masterEntry) {
      const hit = getCachedDecodedAudioBuffer(masterEntry.url);
      if (hit) return hit;
    }
    const masterTrack = this.ctx.session.getState().tracks.find((t) => t.id === 'master');
    const url = masterTrack?.originalUrl ?? masterTrack?.clips[0]?.url;
    if (!url) return undefined;
    return getCachedDecodedAudioBuffer(url) ?? undefined;
  }

  private calibrateTakeMakeupGain(trackId: string): void {
    if (trackId === 'master' || trackId.startsWith('paste-')) return;
    const track = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
    if (!track || !track.activeTakeId || track.id !== track.activeTakeId) return;
    const nodes = this.graph.getTrackNodes(trackId);
    if (!nodes) return;
    const masterBuf = this.getMasterReferenceBuffer();
    if (!masterBuf) return;
    const firstClip = track.clips[0];
    if (!firstClip) return;
    const takeBuf = getCachedDecodedAudioBuffer(firstClip.url) ?? undefined;
    if (!takeBuf) return;
    nodes.makeupGain = computeMakeupGain(
      takeBuf,
      masterBuf,
      firstClip.startTime,
      firstClip.offset,
      firstClip.duration,
    );
  }

  private isTrackLazySkipped(track: DAWTrack): boolean {
    if (track.id === 'master') return false;
    const audition = this.hooks.getAuditionFilter();
    if (audition.auditionTrackId === track.id || audition.auditionLayerIds?.includes(track.id)) {
      return false;
    }
    const state = this.ctx.session.getState();
    const { audibleIds } = resolveAudibleTracks(state, audition, this.graph.trackNodes.keys());
    const explicitlyMuted = Boolean(track.mixer?.muted ?? track.muted) || track.mounted === false;
    const explicitlySolo = Boolean(track.mixer?.solo ?? track.solo);
    if (explicitlyMuted && !explicitlySolo) return true;
    return !audibleIds.has(track.id);
  }

  private computeClipWindow(
    audioBuffer: AudioBuffer,
    offset = 0,
    duration?: number,
  ): { clipWindow: SculptClipWindow; windowKey: string } {
    const bufDur =
      audioBuffer.duration > 0
        ? audioBuffer.duration
        : audioBuffer.sampleRate > 0
          ? audioBuffer.length / audioBuffer.sampleRate
          : 0;
    const off = resolveOffset(bufDur, offset);
    const maxSpan = Math.max(0.01, bufDur - off);
    const dur = duration !== undefined && duration > 0 ? Math.min(duration, maxSpan) : maxSpan;
    const clipWindow: SculptClipWindow = { offsetSec: off, durationSec: dur };
    const windowKey = `${audioBuffer.sampleRate}|${audioBuffer.numberOfChannels}|${audioBuffer.length}|${off.toFixed(4)}|${dur.toFixed(4)}`;
    return { clipWindow, windowKey };
  }

  private resolvePlacementAnchors(
    trackId: string,
    clipId: string,
    clipAnchors?: DAWClip['anchors'],
  ): DAWClip['anchors'] | undefined {
    const effectiveSculpt = this.getEffectiveClipSculpt(trackId, clipId);
    const sculptAnchors =
      effectiveSculpt && canUseNativeWasmSculpt(effectiveSculpt)
        ? (effectiveSculpt.anchors && effectiveSculpt.anchors.length > 0
            ? effectiveSculpt.anchors
            : effectiveSculpt.granularAnchors)
        : undefined;
    if (!sculptAnchors || sculptAnchors.length === 0) {
      return clipAnchors && clipAnchors.length > 0 ? clipAnchors : undefined;
    }
    const mapped = sculptAnchors.map((a) => ({
      position: Math.max(0, Math.min(1, Number(a.position) || 0)),
      radius: Math.max(0.004, Math.min(0.5, Number(a.radius) || 0.02)),
      gainDb: Math.max(-24, Math.min(24, Number(a.gainDb) || 0)),
      timeShift: Math.max(-0.25, Math.min(0.25, Number(a.timeShift) || 0)),
      bend: Math.max(-1, Math.min(1, Number(a.bend) || 0)),
      smash: Math.max(0, Math.min(1, Number(a.smash) || 0)),
      smooth: Math.max(0, Math.min(1, Number(a.smooth) || 0)),
      sharpen: Math.max(0, Math.min(1, Number(a.sharpen) || 0)),
    }));
    if (!clipAnchors || clipAnchors.length === 0) return mapped;
    return [...clipAnchors, ...mapped];
  }

  private buildTrackPlacements(trackId: string): ClipPlacement[] {
    const nodes = this.graph.getTrackNodes(trackId);
    if (!nodes?.players) return [];
    const storeTrack = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
    const activeClips = (storeTrack?.clips ?? []).filter((c) => !c.muted);
    const xfadeInByClip = new Map<string, number>();
    const xfadeOutByClip = new Map<string, number>();
    for (const xf of computeAutoCrossfades(activeClips)) {
      xfadeOutByClip.set(xf.leftClipId, Math.max(xfadeOutByClip.get(xf.leftClipId) ?? 0, xf.durationSec));
      xfadeInByClip.set(xf.rightClipId, Math.max(xfadeInByClip.get(xf.rightClipId) ?? 0, xf.durationSec));
    }
    const clipMap = new Map((storeTrack?.clips ?? []).map((c) => [c.id, c]));
    const inactiveTakeClipIds = new Set<string>();
    for (const lane of storeTrack?.takeLanes ?? []) {
      for (const sc of lane.sourceClips ?? []) {
        if (!clipMap.has(sc.id)) {
          inactiveTakeClipIds.add(sc.id);
        }
      }
    }
    const placements: ClipPlacement[] = [];
    for (const [clipId, handle] of nodes.players.entries()) {
      if (handle.disposed || !handle.loaded) continue;
      if (inactiveTakeClipIds.has(clipId)) continue;
      const storeClip = clipMap.get(clipId);
      if (storeClip?.muted || handle.muted) continue;
      const clipKey = `${trackId}:${clipId}`;
      const meta = this.ctx.host.uploadedClipMeta.get(clipKey);
      const rawDur = meta?.durationSec ?? 0;
      const clipDur = handle.duration ?? rawDur;
      const effectiveOffset = storeClip?.reversed
        ? computeReversedOffset(rawDur, handle.offset, clipDur)
        : resolveOffset(rawDur, handle.offset);
      const explicitFi = storeClip?.fadeIn ?? handle.fadeIn;
      const explicitFo = storeClip?.fadeOut ?? handle.fadeOut;
      const autoFi = xfadeInByClip.get(clipId);
      const autoFo = xfadeOutByClip.get(clipId);
      const fadeInSec =
        explicitFi !== undefined && explicitFi > 0
          ? explicitFi
          : autoFi !== undefined
            ? autoFi
            : explicitFi;
      const fadeOutSec =
        explicitFo !== undefined && explicitFo > 0
          ? explicitFo
          : autoFo !== undefined
            ? autoFo
            : explicitFo;
      const fadeCurve =
        storeClip?.fadeCurve ??
        handle.fadeCurve ??
        (autoFi !== undefined || autoFo !== undefined ? 'equalPower' : undefined);
      const gainDb = storeClip?.gainDb ?? handle.gainDb;
      const pan = storeClip?.pan ?? handle.pan;
      const warpMode = storeClip?.warpMode ?? handle.warpMode;
      const warpMarkers = storeClip?.warpMarkers ?? handle.warpMarkers;
      const anchors = this.resolvePlacementAnchors(trackId, clipId, storeClip?.anchors);
      const gainEnvelope =
        storeClip?.gainEnvelope && storeClip.gainEnvelope.length > 0
          ? shiftGainEnvelopeForSegment(storeClip.gainEnvelope, 0)
          : undefined;
      const devices =
        storeClip?.devices && storeClip.devices.length > 0 ? storeClip.devices : undefined;
      placements.push({
        clipKey,
        clipId,
        startSec: handle.startTime,
        offsetSec: effectiveOffset,
        durationSec: clipDur,
        gain: nodes.makeupGain,
        ...(fadeInSec !== undefined ? { fadeInSec } : {}),
        ...(fadeOutSec !== undefined ? { fadeOutSec } : {}),
        ...(fadeCurve !== undefined ? { fadeCurve } : {}),
        ...(storeClip?.fadeInShape !== undefined ? { fadeInShape: storeClip.fadeInShape } : {}),
        ...(storeClip?.fadeInBend !== undefined ? { fadeInBend: storeClip.fadeInBend } : {}),
        ...(storeClip?.fadeOutShape !== undefined ? { fadeOutShape: storeClip.fadeOutShape } : {}),
        ...(storeClip?.fadeOutBend !== undefined ? { fadeOutBend: storeClip.fadeOutBend } : {}),
        ...(gainDb !== undefined ? { gainDb } : {}),
        ...(pan !== undefined ? { pan } : {}),
        ...(warpMode !== undefined ? { warpMode } : {}),
        ...(warpMarkers && warpMarkers.length > 0 ? { warpMarkers } : {}),
        ...(anchors && anchors.length > 0 ? { anchors } : {}),
        ...(gainEnvelope && gainEnvelope.length > 0 ? { gainEnvelope } : {}),
        ...(devices && devices.length > 0 ? { devices } : {}),
      });
    }
    return placements;
  }

  private syncPlacementsToHost(trackId: string): void {
    const nodes = this.graph.getTrackNodes(trackId);
    if (!nodes) return;
    if (trackId === 'master') {
      this.lastMasterSegmentsKey = '';
      this.syncOriginals();
      return;
    }
    const placements = this.buildTrackPlacements(trackId);
    this.ctx.host.setTrackPlacements(trackId, placements);
  }

  public attachClipPlayer(
    trackId: string,
    clipId: string,
    audioBuffer: AudioBuffer,
    startTime: number,
    offset = 0,
    duration?: number,
    dirtyRange?: [number, number],
  ): void {
    const key = `${trackId}:${clipId}`;
    const sculpt = this.getEffectiveClipSculpt(trackId, clipId);
    const storeClip = this.ctx.session
      .getState()
      .tracks.find((t) => t.id === trackId)
      ?.clips.find((c) => c.id === clipId);
    const isReversed = Boolean(storeClip?.reversed);
    let loadEntry = this.clipLoads.get(key);
    if (!loadEntry) {
      const entryUrl = storeClip?.url || this.pendingUploadBuffers.get(key)?.url || '';
      loadEntry = {
        trackId,
        clipId,
        url: entryUrl,
        startTime,
        offset,
        duration,
        signature: JSON.stringify([entryUrl, startTime, offset, duration, isReversed]),
        reversed: isReversed,
        loaded: true,
        promise: Promise.resolve(),
      };
      this.clipLoads.set(key, loadEntry);
    }

    const hasActiveSculpt = Boolean(sculpt && !isIdentityWaveSculpt(sculpt));
    const useNativeWasm = hasActiveSculpt && canUseNativeWasmSculpt(sculpt);
    const nextMode: 'flat' | 'wasm' | 'js' = !hasActiveSculpt ? 'flat' : useNativeWasm ? 'wasm' : 'js';

    const url = loadEntry.url || storeClip?.url || this.pendingUploadBuffers.get(key)?.url || '';
    let effectiveBuffer: AudioBuffer = audioBuffer;

    if (nextMode === 'js') {
      const { clipWindow, windowKey } = this.computeClipWindow(audioBuffer, offset, duration);
      const reusableTarget =
        loadEntry.sculptMode === 'js' &&
        loadEntry.sculptedBuffer &&
        loadEntry.sculptedWindowKey === windowKey
          ? loadEntry.sculptedBuffer
          : undefined;
      const sculptedBuffer = applyWaveSculptToAudioBuffer(
        audioBuffer,
        sculpt,
        reusableTarget,
        dirtyRange,
        clipWindow,
      );
      loadEntry.sculpt = sculpt;
      loadEntry.sculptMode = 'js';
      loadEntry.sculptedBuffer = sculptedBuffer;
      loadEntry.sculptedWindowKey = windowKey;
      loadEntry.reversed = isReversed;
      loadEntry.loaded = true;
      effectiveBuffer = isReversed ? reverseAudioBuffer(sculptedBuffer) : sculptedBuffer;
      const uploadSig = `${url}|${effectiveBuffer.sampleRate}|${effectiveBuffer.numberOfChannels}|${effectiveBuffer.length}|${JSON.stringify(sculpt)}|${windowKey}|${isReversed ? 'rev' : 'fwd'}`;
      this.ctx.host.uploadClip(key, url, effectiveBuffer, uploadSig);
    } else {
      loadEntry.sculpt = sculpt;
      loadEntry.sculptMode = nextMode;
      loadEntry.sculptedBuffer = undefined;
      loadEntry.sculptedWindowKey = undefined;
      loadEntry.reversed = isReversed;
      loadEntry.loaded = true;
      const rawSig = `${url}|${audioBuffer.sampleRate}|${audioBuffer.numberOfChannels}|${audioBuffer.length}|flat|${isReversed ? 'rev' : 'fwd'}`;
      const existingMeta = this.ctx.host.uploadedClipMeta.get(key);
      if (!existingMeta || existingMeta.signature !== rawSig) {
        effectiveBuffer = isReversed ? reverseAudioBuffer(audioBuffer) : audioBuffer;
        this.ctx.host.uploadClip(key, url, effectiveBuffer, rawSig);
      }
    }

    // If the AudioWorklet is not yet ready, hold a temporary reference so reuploadAllClipsToHost()
    // uploads the PCM the instant host.init() finishes, then releases the JS reference immediately!
    if (this.ctx.host.isClipUploaded(key)) {
      this.pendingUploadBuffers.delete(key);
    } else {
      this.pendingUploadBuffers.set(key, {
        trackId,
        clipId,
        url,
        buffer: audioBuffer,
        startTime,
        offset,
        duration,
      });
    }

    const nodes = this.graph.getOrCreateTrackNodes(trackId);
    if (trackId === 'master') {
      for (const t of this.ctx.session.getState().tracks) {
        if (t.activeTakeId && t.id === t.activeTakeId) {
          this.calibrateTakeMakeupGain(t.id);
        }
      }
    } else {
      this.calibrateTakeMakeupGain(trackId);
    }

    const effectiveOffset = resolveOffset(effectiveBuffer?.duration ?? 0, offset);
    nodes.players.set(clipId, {
      clipId,
      url,
      loaded: true,
      startTime,
      offset: effectiveOffset,
      duration,
      warpMode: storeClip?.warpMode,
      warpMarkers: storeClip?.warpMarkers,
      disposed: false,
    });

    this.syncPlacementsToHost(trackId);
  }

  public areTrackClipsResident(trackId: string): boolean {
    const state = this.ctx.session.getState();
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track || !Array.isArray(track.clips) || track.clips.length === 0) return true;
    const nodes = this.graph.getTrackNodes(trackId);
    for (const clip of track.clips) {
      if (!clip.url) continue;
      const key = `${trackId}:${clip.id}`;
      const uploaded = !this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key);
      const loaded = Boolean(nodes?.players.get(clip.id)?.loaded);
      const placed = this.hasHostPlacement(trackId, clip.id, clip.muted);
      if (!uploaded || !loaded || !placed) return false;
    }
    return true;
  }

  public areAudibleClipsResident(auditionOverride?: AuditionFilter): boolean {
    const state = this.ctx.session.getState();
    const { audibleIds } = resolveAudibleTracks(
      state,
      auditionOverride ?? this.hooks.getAuditionFilter(),
      this.graph.trackNodes.keys(),
    );
    for (const id of audibleIds) {
      if (!this.areTrackClipsResident(id)) return false;
    }
    return true;
  }

  public ensureAudibleClipsAttached(auditionOverride?: AuditionFilter): void {
    if (!this.ctx.host.isReady) return;
    const state = this.ctx.session.getState();
    const { audibleIds } = resolveAudibleTracks(
      state,
      auditionOverride ?? this.hooks.getAuditionFilter(),
      this.graph.trackNodes.keys(),
    );
    for (const track of state.tracks) {
      if (!audibleIds.has(track.id)) continue;
      this.ensureTrackClipsReady(track, this.graph.getTrackNodes(track.id));
    }
  }

  /**
   * Re-keys clip state from an `/api/editing/audio/...` proxy URL to its canonical direct R2 URL
   * for the identical audio resource without tearing down already-uploaded WASM PCM.
   */
  public upgradeClipUrl(
    trackId: string,
    clipId: string,
    previousUrl: string,
    nextUrl: string,
  ): boolean {
    if (!previousUrl || !nextUrl || previousUrl === nextUrl) return false;
    this.urlUpgrades.set(previousUrl, nextUrl);

    const key = `${trackId}:${clipId}`;
    const loadEntry = this.clipLoads.get(key);
    if (loadEntry && loadEntry.url === previousUrl) {
      loadEntry.url = nextUrl;
      loadEntry.signature = JSON.stringify([
        nextUrl,
        loadEntry.startTime,
        loadEntry.offset,
        loadEntry.duration,
        Boolean(loadEntry.reversed),
      ]);
    }

    const pending = this.pendingUploadBuffers.get(key);
    if (pending && pending.url === previousUrl) {
      pending.url = nextUrl;
    }

    const player = this.graph.getTrackNodes(trackId)?.players.get(clipId);
    if (player && player.url === previousUrl) {
      player.url = nextUrl;
    }

    const meta = this.ctx.host.uploadedClipMeta.get(key);
    if (meta && meta.url === previousUrl) {
      meta.url = nextUrl;
      if (meta.signature.startsWith(`${previousUrl}|`)) {
        meta.signature = `${nextUrl}${meta.signature.slice(previousUrl.length)}`;
      }
    }

    const uploaded = !this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key);
    const loaded =
      this.clipLoads.get(key)?.url === nextUrl &&
      Boolean(this.graph.getTrackNodes(trackId)?.players.get(clipId)?.loaded);
    return uploaded && loaded;
  }

  /**
   * Synchronously promotes an already-decoded clip buffer from RAM (`pendingUploadBuffers` or
   * `resolvedDecodedBuffers`) straight into WASM, flushing past any throttled background
   * `uploadClipAsync` stream in < 15ms so Lane Play / Solo enters the 1-quantum hot-switch path.
   */
  public flushDecodedClipToHost(trackId: string, clipId: string): boolean {
    if (!this.ctx.isInitialized || !this.ctx.host.isReady) return false;
    const state = this.ctx.session.getState();
    const track = state.tracks.find((t) => t.id === trackId);
    const clip = track?.clips.find((c) => c.id === clipId);
    if (!track || !clip || !clip.url) return false;

    const key = `${trackId}:${clipId}`;
    const loadedEntry = this.clipLoads.get(key);
    const playerLoaded =
      loadedEntry?.url === clip.url &&
      Boolean(this.graph.getTrackNodes(trackId)?.players.get(clipId)?.loaded);
    if (this.ctx.host.isClipUploaded(key) && playerLoaded) {
      if (!this.hasHostPlacement(trackId, clip.id, clip.muted)) {
        this.syncPlacementsToHost(trackId);
        return true;
      }
      return false;
    }

    const pending = this.pendingUploadBuffers.get(key);
    const buffer =
      (pending && pending.url === clip.url ? pending.buffer : undefined) ??
      clip.buffer ??
      getCachedDecodedAudioBuffer(clip.url) ??
      undefined;
    if (!buffer) return false;

    const isReversed = Boolean(clip.reversed);
    const signature = JSON.stringify([clip.url, clip.startTime, clip.offset, clip.duration, isReversed]);
    this.clipLoads.set(key, {
      trackId,
      clipId,
      url: clip.url,
      startTime: clip.startTime,
      offset: clip.offset,
      duration: clip.duration,
      signature,
      reversed: isReversed,
      loaded: true,
      promise: Promise.resolve(),
    });
    this.attachClipPlayer(trackId, clipId, buffer, clip.startTime, clip.offset, clip.duration);
    return this.ctx.host.isClipUploaded(key);
  }

  /**
   * Two-phase background stem preloader:
   * - Phase 1 (fetch + decode via `getDecodedAudioBuffer`): ALWAYS runs as soon as stems are synced,
   *   even BEFORE `isInitialized && host.isReady`, populating `resolvedDecodedBuffers` + `pendingUploadBuffers`.
   * - Phase 2 (WASM `uploadClipAsync` + `syncPlacementsToHost`): runs whenever `isInitialized && host.isReady`
   *   via paced 512KB `clip.chunk` slices (0 worklet xruns, instant urgent flush on Lane Play / Solo).
   */
  public startBackgroundStemPreload(): Promise<void> {
    if (this.ctx.offline) {
      return Promise.resolve();
    }
    if (typeof OfflineAudioContext === 'undefined' && typeof AudioContext === 'undefined') {
      return Promise.resolve();
    }
    if (this.preloadInFlight) {
      this.preloadAgain = true;
      return this.preloadInFlight;
    }

    const project = this.ctx.project;
    this.preloadInFlight = (async () => {
      do {
        this.preloadAgain = false;
        const state = this.ctx.session.getState();
        const hostReady = this.ctx.isInitialized && this.ctx.host.isReady;
        const hasSolo = state.tracks.some(
          (t) => t.id !== 'master' && t.mounted !== false && Boolean(t.mixer?.solo ?? t.solo),
        );
        interface PreloadItem {
          track: DAWTrack;
          clip: DAWTrack['clips'][number];
          key: string;
          priority: 'high' | 'normal';
        }
        const audibleQueue: PreloadItem[] = [];
        const inactiveQueue: PreloadItem[] = [];

        for (const track of state.tracks) {
          if (track.mounted === false || !Array.isArray(track.clips) || track.clips.length === 0) {
            continue;
          }
          const isMuted = Boolean(track.mixer?.muted ?? track.muted);
          const isSolo = Boolean(track.mixer?.solo ?? track.solo);
          const isAudible =
            track.id === 'master' || (!isMuted && (!hasSolo || isSolo)) || isSolo;
          for (const clip of track.clips) {
            if (!clip.url) continue;
            const key = `${track.id}:${clip.id}`;
            if (this.loading.has(key) || this.preloadingClips.has(key)) continue;
            if (hostReady) {
              const alreadyUploaded = !this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key);
              const playerLoaded =
                this.clipLoads.get(key)?.url === clip.url &&
                Boolean(this.graph.getTrackNodes(track.id)?.players.get(clip.id)?.loaded);
              const placed = this.hasHostPlacement(track.id, clip.id, clip.muted);
              if (alreadyUploaded && playerLoaded && placed) continue;
            } else {
              const cachedBuf = clip.buffer ?? getCachedDecodedAudioBuffer(clip.url);
              if (cachedBuf) {
                const pending = this.pendingUploadBuffers.get(key);
                if (!pending || pending.url !== clip.url) {
                  this.pendingUploadBuffers.set(key, {
                    trackId: track.id,
                    clipId: clip.id,
                    url: clip.url,
                    buffer: cachedBuf,
                    startTime: clip.startTime,
                    offset: clip.offset,
                    duration: clip.duration,
                  });
                }
                continue;
              }
            }
            const item: PreloadItem = {
              track,
              clip,
              key,
              priority: isAudible ? 'high' : 'normal',
            };
            if (isAudible) audibleQueue.push(item);
            else inactiveQueue.push(item);
          }
        }

        const preloadBatch = async (items: PreloadItem[]) => {
          await Promise.allSettled(
            items.map(async ({ track, clip, key, priority }) => {
              if (project !== this.ctx.project) return;

              // Phase 1: Fetch + decode into RAM (`resolvedDecodedBuffers` + `pendingUploadBuffers`)
              const existingPending = this.pendingUploadBuffers.get(key);
              let audioBuffer =
                (existingPending && existingPending.url === clip.url ? existingPending.buffer : undefined) ??
                clip.buffer ??
                getCachedDecodedAudioBuffer(clip.url) ??
                undefined;

              if (!audioBuffer) {
                const inFlightPreload = this.preloadingClips.get(key);
                if (inFlightPreload && this.preloadingClipUrls.get(key) === clip.url) {
                  await inFlightPreload;
                  if (project !== this.ctx.project) return;
                  const resolvedPending = this.pendingUploadBuffers.get(key);
                  audioBuffer =
                    (resolvedPending && resolvedPending.url === clip.url ? resolvedPending.buffer : undefined) ??
                    getCachedDecodedAudioBuffer(clip.url) ??
                    undefined;
                } else {
                  const decodeTask = (async () => {
                    const decoded = await getDecodedAudioBuffer(clip.url, priority);
                    if (project !== this.ctx.project) return;
                    setCachedDecodedAudioBuffer(clip.url, decoded);
                    const aliasedUrl = this.urlUpgrades.get(clip.url);
                    if (aliasedUrl) {
                      setCachedDecodedAudioBuffer(aliasedUrl, decoded);
                    }
                    const liveClip = this.ctx.session
                      .getState()
                      .tracks.find((t) => t.id === track.id)
                      ?.clips.find((c) => c.id === clip.id);
                    const effectiveUrl = aliasedUrl && liveClip?.url === aliasedUrl ? aliasedUrl : clip.url;
                    if (!liveClip || liveClip.url === effectiveUrl) {
                      this.pendingUploadBuffers.set(key, {
                        trackId: track.id,
                        clipId: clip.id,
                        url: effectiveUrl,
                        buffer: decoded,
                        startTime: liveClip?.startTime ?? clip.startTime,
                        offset: liveClip?.offset ?? clip.offset,
                        duration: liveClip?.duration ?? clip.duration,
                      });
                    }
                  })();
                  this.preloadingClips.set(key, decodeTask);
                  this.preloadingClipUrls.set(key, clip.url);
                  try {
                    await decodeTask;
                  } catch (err) {
                    if (!(err && typeof err === 'object' && 'name' in err && err.name === 'AbortError')) {
                      console.warn(`[clips] Preload skipped for ${key}:`, err);
                    }
                    return;
                  } finally {
                    if (this.preloadingClips.get(key) === decodeTask) {
                      this.preloadingClips.delete(key);
                      this.preloadingClipUrls.delete(key);
                    }
                  }
                  if (project !== this.ctx.project) return;
                  const resolvedPending = this.pendingUploadBuffers.get(key);
                  const aliasedUrl = this.urlUpgrades.get(clip.url);
                  const targetUrl = aliasedUrl ?? clip.url;
                  audioBuffer =
                    (resolvedPending && (resolvedPending.url === clip.url || resolvedPending.url === targetUrl)
                      ? resolvedPending.buffer
                      : undefined) ??
                    getCachedDecodedAudioBuffer(targetUrl) ??
                    getCachedDecodedAudioBuffer(clip.url) ??
                    undefined;
                }
              } else {
                setCachedDecodedAudioBuffer(clip.url, audioBuffer);
                if (!existingPending || existingPending.url !== clip.url) {
                  this.pendingUploadBuffers.set(key, {
                    trackId: track.id,
                    clipId: clip.id,
                    url: clip.url,
                    buffer: audioBuffer,
                    startTime: clip.startTime,
                    offset: clip.offset,
                    duration: clip.duration,
                  });
                }
              }

              if (!audioBuffer || project !== this.ctx.project) return;

              // Phase 2: Stream decoded PCM into WASM whenever initialized & AudioWorklet ready
              if (!this.ctx.isInitialized || !this.ctx.host.isReady) {
                return;
              }

              const liveTrack = this.ctx.session.getState().tracks.find((t) => t.id === track.id);
              const liveClip = liveTrack?.clips.find((c) => c.id === clip.id);
              if (!liveTrack || !liveClip || !liveClip.url) return;
              const effectiveUrl = liveClip.url;
              if (effectiveUrl !== clip.url && effectiveUrl !== this.urlUpgrades.get(clip.url)) {
                return;
              }

              const alreadyUploaded = !this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key);
              const alreadyLoaded =
                this.clipLoads.get(key)?.url === effectiveUrl &&
                Boolean(this.graph.getTrackNodes(track.id)?.players.get(clip.id)?.loaded);
              if (alreadyUploaded && alreadyLoaded) {
                this.pendingUploadBuffers.delete(key);
                if (!this.hasHostPlacement(track.id, liveClip.id, liveClip.muted)) {
                  this.syncPlacementsToHost(track.id);
                }
                return;
              }

              const sculpt = this.getEffectiveClipSculpt(track.id, clip.id);
              const isReversed = Boolean(liveClip.reversed);
              const hasActiveSculpt = Boolean(sculpt && !isIdentityWaveSculpt(sculpt));
              const useNativeWasm = hasActiveSculpt && canUseNativeWasmSculpt(sculpt);
              const sculptMode: 'flat' | 'wasm' | 'js' = !hasActiveSculpt
                ? 'flat'
                : useNativeWasm
                  ? 'wasm'
                  : 'js';
              let sculptedBuffer: AudioBuffer = audioBuffer;
              let sculptedWindowKey: string | undefined;
              let sculptHash = 'flat';
              if (sculptMode === 'js') {
                const { clipWindow, windowKey } = this.computeClipWindow(
                  audioBuffer,
                  liveClip.offset,
                  liveClip.duration,
                );
                sculptedBuffer = applyWaveSculptToAudioBuffer(
                  audioBuffer,
                  sculpt,
                  undefined,
                  undefined,
                  clipWindow,
                );
                sculptedWindowKey = windowKey;
                sculptHash = `${JSON.stringify(sculpt)}|${windowKey}`;
              }
              const effectiveBuffer = isReversed ? reverseAudioBuffer(sculptedBuffer) : sculptedBuffer;
              const uploadSig = `${effectiveUrl}|${effectiveBuffer.sampleRate}|${effectiveBuffer.numberOfChannels}|${effectiveBuffer.length}|${sculptHash}|${isReversed ? 'rev' : 'fwd'}`;
              const signature = JSON.stringify([
                effectiveUrl,
                liveClip.startTime,
                liveClip.offset,
                liveClip.duration,
                isReversed,
              ]);

              await this.ctx.host.uploadClipAsync(key, effectiveUrl, effectiveBuffer, uploadSig);
              if (project !== this.ctx.project || !this.ctx.isInitialized || !this.ctx.host.isReady) {
                return;
              }
              if (!this.ctx.host.isClipUploaded(key)) return;

              const postTrack = this.ctx.session.getState().tracks.find((t) => t.id === track.id);
              const postClip = postTrack?.clips.find((c) => c.id === clip.id);
              if (!postTrack || !postClip || postClip.url !== effectiveUrl) return;

              this.pendingUploadBuffers.delete(key);
              const currentEntry = this.clipLoads.get(key);
              const currentPlayer = this.graph.getTrackNodes(track.id)?.players.get(clip.id);
              if (currentEntry?.signature === signature && currentEntry.loaded && currentPlayer?.loaded) {
                if (!this.hasHostPlacement(track.id, postClip.id, postClip.muted)) {
                  this.syncPlacementsToHost(track.id);
                }
                return;
              }

              this.clipLoads.set(key, {
                trackId: track.id,
                clipId: clip.id,
                url: effectiveUrl,
                startTime: postClip.startTime,
                offset: postClip.offset,
                duration: postClip.duration,
                signature,
                sculpt,
                sculptMode,
                ...(sculptMode === 'js' ? { sculptedBuffer, sculptedWindowKey } : {}),
                reversed: isReversed,
                loaded: true,
                promise: Promise.resolve(),
              });

              const nodes = this.graph.getOrCreateTrackNodes(postTrack);
              if (track.id !== 'master') {
                this.calibrateTakeMakeupGain(track.id);
              }
              const effectiveOffset = resolveOffset(effectiveBuffer.duration, postClip.offset);
              nodes.players.set(clip.id, {
                clipId: clip.id,
                url: effectiveUrl,
                loaded: true,
                startTime: postClip.startTime,
                offset: effectiveOffset,
                duration: postClip.duration,
                disposed: false,
              });
              this.syncPlacementsToHost(track.id);
            }),
          );
        };

        // Audible stems fetch & decode in ONE parallel high-priority HTTP/2 wave before inactive stems
        if (audibleQueue.length > 0) {
          await preloadBatch(audibleQueue);
        }
        if (inactiveQueue.length > 0 && project === this.ctx.project) {
          await preloadBatch(inactiveQueue);
        }
      } while (this.preloadAgain && project === this.ctx.project);
    })().finally(() => {
      this.preloadInFlight = null;
    });

    return this.preloadInFlight;
  }

  /**
   * Uploads currently audible decoded / pending clips urgently (in 512KB chunks) and kicks off
   * low-priority paced background preloading for remaining stems (zero 444MB first-play burst).
   */
  public reuploadAllClipsToHost(): void {
    const touchedTracks = new Set<string>();
    const state = this.ctx.session.getState();
    const { audibleIds } = resolveAudibleTracks(
      state,
      this.hooks.getAuditionFilter(),
      this.graph.trackNodes.keys(),
    );

    // 1. Flush pending pre-init buffers ONLY for currently audible tracks synchronously;
    //    non-audible stems stream asynchronously via startBackgroundStemPreload()
    for (const [key, pending] of [...this.pendingUploadBuffers.entries()]) {
      if (!audibleIds.has(pending.trackId) && state.tracks.length > 0) continue;
      const entry = this.clipLoads.get(key);
      const startTime = entry?.startTime ?? pending.startTime;
      const offset = entry?.offset ?? pending.offset;
      const duration = entry?.duration ?? pending.duration;
      this.attachClipPlayer(pending.trackId, pending.clipId, pending.buffer, startTime, offset, duration);
      touchedTracks.add(pending.trackId);
    }

    // 2. Verify every audible clipLoad entry is uploaded to host and its placements are synced
    for (const [key, entry] of [...this.clipLoads.entries()]) {
      if (!audibleIds.has(entry.trackId) && state.tracks.length > 0) continue;
      const alreadyUploaded = this.ctx.host.isClipUploaded(key);
      const playerLoaded = Boolean(this.graph.getTrackNodes(entry.trackId)?.players.get(entry.clipId)?.loaded);
      if (!alreadyUploaded || !playerLoaded) {
        const cached = getCachedDecodedAudioBuffer(entry.url);
        if (cached) {
          this.attachClipPlayer(entry.trackId, entry.clipId, cached, entry.startTime, entry.offset, entry.duration);
          touchedTracks.add(entry.trackId);
        } else if (this.ctx.host.hasWorklet && !this.loading.has(key)) {
          this.clipLoads.delete(key);
          const player = this.graph.getTrackNodes(entry.trackId)?.players.get(entry.clipId);
          if (player) player.loaded = false;
          void this.hooks.loadClip(entry.trackId, entry.clipId, entry.url, entry.startTime, entry.offset, entry.duration);
        }
      } else {
        touchedTracks.add(entry.trackId);
      }
    }

    // 3. Ensure every audible track's clips in session state are uploaded (or scheduled for load)
    for (const track of state.tracks) {
      if (!audibleIds.has(track.id) || !Array.isArray(track.clips)) continue;
      for (const clip of track.clips) {
        if (!clip.url) continue;
        const key = `${track.id}:${clip.id}`;
        const uploaded = !this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key);
        const playerLoaded = Boolean(this.graph.getTrackNodes(track.id)?.players.get(clip.id)?.loaded);
        if (uploaded && playerLoaded) {
          touchedTracks.add(track.id);
          continue;
        }
        const cached = getCachedDecodedAudioBuffer(clip.url);
        if (cached) {
          const isReversed = Boolean(clip.reversed);
          const signature = JSON.stringify([clip.url, clip.startTime, clip.offset, clip.duration, isReversed]);
          this.clipLoads.set(key, {
            trackId: track.id,
            clipId: clip.id,
            url: clip.url,
            startTime: clip.startTime,
            offset: clip.offset,
            duration: clip.duration,
            signature,
            reversed: isReversed,
            loaded: true,
            promise: Promise.resolve(),
          });
          this.attachClipPlayer(track.id, clip.id, cached, clip.startTime, clip.offset, clip.duration);
          touchedTracks.add(track.id);
        } else if (!this.loading.has(key)) {
          if (this.clipLoads.get(key)?.loaded) this.clipLoads.delete(key);
          void this.hooks.loadClip(track.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
        }
      }
    }

    // 4. Re-sync placements for every touched track so WASM has up-to-date timeline placements
    for (const tid of touchedTracks) {
      this.syncPlacementsToHost(tid);
    }
    this.lastMasterSegmentsKey = '';
    this.syncOriginals();

    // 5. Stream remaining stems into WASM asynchronously at low priority
    if (!this.ctx.offline) {
      void this.startBackgroundStemPreload();
    }
  }

  public attachAllDecodedPlayers(): void {
    this.reuploadAllClipsToHost();
  }

  public ensureTrackClipsReady(track: DAWTrack, nodes: TrackAudioNodes | undefined): void {
    if (!Array.isArray(track.clips)) return;
    for (const clip of track.clips) {
      if (!clip.url) continue;
      const key = `${track.id}:${clip.id}`;
      const loaded = Boolean(nodes?.players.get(clip.id)?.loaded);
      const uploaded = !this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key);
      if (!loaded || !uploaded) {
        if (this.flushDecodedClipToHost(track.id, clip.id)) {
          continue;
        }
        if (!this.loading.has(key)) {
          const cached = getCachedDecodedAudioBuffer(clip.url);
          if (cached && this.ctx.host.isReady) {
            this.attachClipPlayer(track.id, clip.id, cached, clip.startTime, clip.offset, clip.duration);
          } else {
            if (this.clipLoads.get(key)?.loaded) this.clipLoads.delete(key);
            void this.hooks.loadClip(track.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
          }
        }
      } else {
        const entry = this.clipLoads.get(key);
        const expectedSculpt = this.getEffectiveClipSculpt(track.id, clip.id);
        const buf = entry ? getCachedDecodedAudioBuffer(entry.url) : null;
        if (entry && buf && entry.sculpt !== expectedSculpt) {
          this.attachClipPlayer(track.id, clip.id, buf, entry.startTime, entry.offset, entry.duration);
        } else if (!this.hasHostPlacement(track.id, clip.id, clip.muted)) {
          this.syncPlacementsToHost(track.id);
        }
      }
    }
  }

  public getAudibleLoadingPromises(): Promise<void>[] {
    const state = this.ctx.session.getState();
    const tracks = state.tracks;
    if (tracks.length === 0) {
      return [...this.loading.values()];
    }

    const { audibleIds } = resolveAudibleTracks(
      state,
      this.hooks.getAuditionFilter(),
      this.graph.trackNodes.keys(),
    );

    for (const t of tracks) {
      if (!audibleIds.has(t.id) || !Array.isArray(t.clips)) continue;
      for (const clip of t.clips) {
        if (!clip.url) continue;
        const key = `${t.id}:${clip.id}`;
        const loadedUrl = this.clipLoads.get(key)?.url;
        const playerLoaded =
          loadedUrl === clip.url && Boolean(this.graph.getTrackNodes(t.id)?.players.get(clip.id)?.loaded);
        const uploaded = !this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key);
        if (!playerLoaded || !uploaded) {
          if (this.flushDecodedClipToHost(t.id, clip.id)) {
            continue;
          }
          if (!this.loading.has(key)) {
            const cached = getCachedDecodedAudioBuffer(clip.url);
            if (cached && this.ctx.host.isReady) {
              this.attachClipPlayer(t.id, clip.id, cached, clip.startTime, clip.offset, clip.duration);
            } else {
              if (this.clipLoads.get(key)?.loaded) this.clipLoads.delete(key);
              void this.hooks.loadClip(t.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
            }
          }
        }
      }
    }

    if (this.loading.size === 0) return [];

    const result: Promise<void>[] = [];
    for (const [key, loadPromise] of this.loading.entries()) {
      const meta = this.clipLoads.get(key);
      const trackId = meta?.trackId ?? key.split(':')[0];
      if (audibleIds.has(trackId)) {
        if (meta?.url) {
          void fetchAudioArrayBuffer(meta.url, 'high').catch((err) => {
            console.warn('[clips] high-priority audio fetch warning:', err);
          });
        }
        result.push(loadPromise);
      }
    }
    return result;
  }

  public loadClip(
    trackId: string,
    clipId: string,
    url: string,
    startTime: number,
    offset = 0,
    duration?: number,
  ): Promise<void> {
    const key = `${trackId}:${clipId}`;
    const liveClip = this.ctx.session
      .getState()
      .tracks.find((t) => t.id === trackId)
      ?.clips.find((c) => c.id === clipId);
    const isReversed = Boolean(liveClip?.reversed);
    const signature = JSON.stringify([url, startTime, offset, duration, isReversed]);
    const previous = this.clipLoads.get(key);
    if (previous?.signature === signature) return previous.promise;
    if (previous && previous.url !== url) {
      const existingNodes = this.graph.getTrackNodes(trackId);
      if (existingNodes) {
        const stale = existingNodes.players.get(clipId);
        if (stale) {
          stale.disposed = true;
          existingNodes.players.delete(clipId);
        }
      }
      this.ctx.host.removeClip(key);
    }

    const project = this.ctx.project;
    const entry: ClipLoadEntry = {
      trackId,
      clipId,
      url,
      startTime,
      offset,
      duration,
      signature,
      reversed: isReversed,
      loaded: false,
      promise: Promise.resolve(),
    };

    entry.promise = Promise.resolve().then(async () => {
      if (project !== this.ctx.project || this.clipLoads.get(key) !== entry) return;

      // Headless / non-browser environments without Web Audio decoding
      if (typeof OfflineAudioContext === 'undefined' && typeof AudioContext === 'undefined') {
        await this.hooks.init();
        if (project !== this.ctx.project || this.clipLoads.get(key) !== entry) return;
        const nodes = this.graph.getOrCreateTrackNodes(trackId);
        entry.loaded = true;
        nodes.players.set(clipId, {
          clipId,
          url,
          loaded: true,
          startTime,
          offset,
          duration,
          disposed: false,
        });
        return;
      }

      const audition = this.hooks.getAuditionFilter();
      const targetTrack = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
      const isAudibleTrack = Boolean(
        targetTrack &&
          targetTrack.mounted !== false &&
          (!(targetTrack.mixer?.muted ?? targetTrack.muted) || Boolean(targetTrack.mixer?.solo ?? targetTrack.solo)),
      );
      const priority =
        trackId === 'master' ||
        isAudibleTrack ||
        audition.auditionTrackId === trackId ||
        Boolean(audition.auditionLayerIds?.includes(trackId))
          ? 'high'
          : 'normal';

      let audioBuffer: AudioBuffer | undefined = getCachedDecodedAudioBuffer(url) ?? undefined;
      if (!audioBuffer) {
        const inFlightPreload = this.preloadingClips.get(key);
        if (inFlightPreload && this.preloadingClipUrls.get(key) === url) {
          try {
            await inFlightPreload;
          } catch (err) {
            console.warn(`[clips] In-flight preload failed for ${key}, retrying:`, err);
          }
          if (project !== this.ctx.project || this.clipLoads.get(key) !== entry) return;
          const pending = this.pendingUploadBuffers.get(key);
          audioBuffer =
            (pending && pending.url === url ? pending.buffer : undefined) ??
            getCachedDecodedAudioBuffer(url) ??
            undefined;
        }
      }
      if (!audioBuffer) {
        audioBuffer = await getDecodedAudioBuffer(url, priority);
      }
      if (project !== this.ctx.project || this.clipLoads.get(key) !== entry) return;
      setCachedDecodedAudioBuffer(url, audioBuffer);
      this.attachClipPlayer(
        entry.trackId,
        entry.clipId,
        audioBuffer,
        entry.startTime,
        entry.offset,
        entry.duration,
      );
    });

    const handledPromise = entry.promise
      .catch((error) => {
        if (this.clipLoads.get(key) === entry) this.clipLoads.delete(key);
        if (
          project !== this.ctx.project ||
          this.clipLoads.get(key) !== entry ||
          (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')
        ) {
          return;
        }
        throw error;
      })
      .finally(() => {
        if (this.loading.get(key) === handledPromise) this.loading.delete(key);
      });
    entry.promise = handledPromise;
    this.clipLoads.set(key, entry);
    this.loading.set(key, handledPromise);
    return handledPromise;
  }

  public updateClipTransport(
    trackId: string,
    clipId: string,
    startTime: number,
    offset = 0,
    duration?: number,
  ): void {
    const key = `${trackId}:${clipId}`;
    const existing = this.clipLoads.get(key);
    if (existing) {
      existing.startTime = startTime;
      existing.offset = offset;
      existing.duration = duration;
      existing.signature = JSON.stringify([
        existing.url,
        startTime,
        offset,
        duration,
        Boolean(existing.reversed),
      ]);
    }
    this.lastSyncedClipSig.delete(trackId);
    if (trackId === 'master') {
      this.lastMasterSegmentsKey = '';
    }
    const trackNode = this.graph.getTrackNodes(trackId);
    if (!trackNode) return;
    const handle = trackNode.players.get(clipId);
    if (handle) {
      handle.startTime = startTime;
      handle.offset = offset;
      handle.duration = duration;
      this.syncPlacementsToHost(trackId);
    }
  }

  public syncTrackClips(track: DAWTrack, skipOriginals = false): void {
    const trackId = track.id;
    const clipsList = track.clips ?? [];
    const trackSculptSig = track.sculpt
      ? `${track.sculpt.mode ?? ''}:${JSON.stringify(track.sculpt.nodes ?? [])}:${JSON.stringify(track.sculpt.anchors ?? [])}`
      : '';
    const clipSig = `${trackSculptSig}#${clipsList
      .map((c) => {
        const warpSig = `${c.warpMode ?? ''}:${c.warpMarkers?.map((m) => `${m.timelineSec}:${m.sourceSec}`).join(',') ?? ''}`;
        const gainEnvSig =
          c.gainEnvelope?.map((pt) => `${pt.relSec}:${pt.gainDb}:${pt.curve ?? 0}`).join(',') ?? '';
        const devSig =
          c.devices
            ?.map((d) => `${d.id}:${d.kind}:${d.enabled ? 1 : 0}:${d.bypassed ? 1 : 0}:${JSON.stringify(d.params ?? {})}`)
            .join(',') ?? '';
        const fadeShapeSig = `${c.fadeInShape ?? ''}:${c.fadeInBend ?? ''}:${c.fadeOutShape ?? ''}:${c.fadeOutBend ?? ''}`;
        const anchorSig =
          c.anchors
            ?.map((a) => `${a.position}:${a.radius}:${a.gainDb}:${a.timeShift}:${a.bend}:${a.smash}:${a.smooth}:${a.sharpen}`)
            .join(',') ?? '';
        const clipSculptSig = c.sculpt
          ? `${c.sculpt.mode ?? ''}:${JSON.stringify(c.sculpt.nodes ?? [])}:${JSON.stringify(c.sculpt.anchors ?? [])}`
          : '';
        return `${c.id}|${c.url}|${c.startTime}|${c.offset}|${c.duration}|${c.fadeIn ?? 0}|${c.fadeOut ?? 0}|${c.fadeCurve ?? ''}|${fadeShapeSig}|${c.gainDb ?? 0}|${c.pan ?? 0}|${c.muted ? 1 : 0}|${c.reversed ? 1 : 0}|${warpSig}|${gainEnvSig}|${devSig}|${anchorSig}|${clipSculptSig}`;
      })
      .join(';')}`;
    const nodes = this.graph.getTrackNodes(trackId);

    // Zero Multi-GB Leak: skip lazy muted stems until unmuted, soloed, or focused!
    const lazySkip = this.isTrackLazySkipped(track);

    if (
      this.lastSyncedClipSig.get(trackId) === clipSig &&
      (lazySkip || clipsList.every((c) => !c.url || Boolean(this.clipLoads.get(`${trackId}:${c.id}`))))
    ) {
      return;
    }

    const wantedIds = new Set(clipsList.map((c) => c.id));
    let placementMetadataUpdated = false;
    const removedBlobUrls: string[] = [];

    for (const [key, entry] of [...this.clipLoads.entries()]) {
      if (!key.startsWith(`${trackId}:`)) continue;
      const clipId = key.slice(trackId.length + 1);
      if (!wantedIds.has(clipId)) {
        if (entry.url?.startsWith('blob:')) removedBlobUrls.push(entry.url);
        this.clipLoads.delete(key);
        this.loading.delete(key);
        this.preloadingClips.delete(key);
        this.preloadingClipUrls.delete(key);
        this.pendingUploadBuffers.delete(key);
        this.ctx.host.removeClip(key);
        placementMetadataUpdated = true;
      }
    }

    if (nodes) {
      for (const [clipId, handle] of [...nodes.players.entries()]) {
        if (!wantedIds.has(clipId)) {
          handle.disposed = true;
          nodes.players.delete(clipId);
          placementMetadataUpdated = true;
        }
      }
    }

    if (!lazySkip) {
      for (const clip of clipsList) {
        if (!clip.url) continue;
        const key = `${trackId}:${clip.id}`;
        const isReversed = Boolean(clip.reversed);
        const signature = JSON.stringify([clip.url, clip.startTime, clip.offset, clip.duration, isReversed]);
        const existing = this.clipLoads.get(key);
        const alreadyUploaded = !this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key);
        if (
          existing &&
          existing.signature === signature &&
          Boolean(existing.reversed) === isReversed &&
          existing.loaded &&
          alreadyUploaded
        ) {
          const handle = nodes?.players.get(clip.id);
          if (handle) {
            handle.fadeIn = clip.fadeIn;
            handle.fadeOut = clip.fadeOut;
            handle.fadeCurve = clip.fadeCurve;
            handle.gainDb = clip.gainDb;
            handle.pan = clip.pan;
            handle.warpMode = clip.warpMode;
            handle.warpMarkers = clip.warpMarkers;
            handle.muted = clip.muted;
            placementMetadataUpdated = true;
          }
          continue;
        }
        if (existing && existing.url !== clip.url) {
          if (existing.url?.startsWith('blob:')) removedBlobUrls.push(existing.url);
          this.clipLoads.delete(key);
          this.loading.delete(key);
          this.preloadingClips.delete(key);
          this.preloadingClipUrls.delete(key);
          this.pendingUploadBuffers.delete(key);
          this.ctx.host.removeClip(key);
        }

        const cachedBuffer =
          clip.buffer ??
          getCachedDecodedAudioBuffer(clip.url) ??
          (clip.opfsKey ? getCachedDecodedAudioBuffer(`opfs://${clip.opfsKey}`) : null);
        if (cachedBuffer) {
          const entry: ClipLoadEntry = {
            trackId,
            clipId: clip.id,
            url: clip.url,
            startTime: clip.startTime,
            offset: clip.offset,
            duration: clip.duration,
            signature,
            reversed: isReversed,
            loaded: true,
            promise: Promise.resolve(),
          };
          this.clipLoads.set(key, entry);
          this.attachClipPlayer(trackId, clip.id, cachedBuffer, clip.startTime, clip.offset, clip.duration);
        } else {
          const loadUrl =
            clip.opfsKey && clip.url.startsWith('blob:') ? `opfs://${clip.opfsKey}` : clip.url;
          void this.hooks.loadClip(trackId, clip.id, loadUrl, clip.startTime, clip.offset, clip.duration);
        }
      }
    }

    for (const staleUrl of removedBlobUrls) {
      this.revokeBlobUrlIfUnused(staleUrl);
    }

    this.lastSyncedClipSig.set(trackId, clipSig);

    if (placementMetadataUpdated && trackId !== 'master') {
      this.syncPlacementsToHost(trackId);
    }

    if (trackId === 'master') {
      this.lastMasterSegmentsKey = '';
      if (!skipOriginals) {
        this.syncOriginals();
      }
    } else if (lazySkip && !this.ctx.offline) {
      // Queue background preload (Phase 1 decode even pre-init; Phase 2 WASM upload once ready)
      void this.startBackgroundStemPreload();
    }
  }

  public syncAllTracks(tracks: DAWTrack[], bpm: number): void {
    // Always push full state unconditionally on Undo/Redo/Revert-All (even when devices === [])!
    this.lastSyncedClipSig.clear();
    this.lastSyncedFxSig.clear();
    this.lastSyncedMixerSig.clear();
    this.lastSyncedSculptSig.clear();

    if (bpm > 0 && Math.abs(this.ctx.pendingBpm - bpm) > 0.01) {
      this.ctx.setBpm(bpm);
    }
    const wantedTrackIds = new Set(tracks.map((t) => t.id));
    for (const existingId of [...this.graph.trackNodes.keys()]) {
      if (existingId !== 'master' && !wantedTrackIds.has(existingId)) {
        this.hooks.disposeTrack(existingId);
      }
    }
    for (const track of tracks) {
      const nodes = this.graph.getOrCreateTrackNodes(track);
      nodes.lastSentMixer = undefined;
      const isSynthOnly =
        track.type === 'pianoroll' ||
        track.type === 'sequencer' ||
        track.type === 'strudel';
      if (isSynthOnly || Boolean(track.instrumentKind)) {
        this.hooks.scheduleTrack(track);
      }
      const hasLoadedClips =
        nodes.players.size > 0 ||
        [...this.clipLoads.keys()].some((k) => k.startsWith(`${track.id}:`));
      if (!isSynthOnly || track.clips.length > 0 || hasLoadedClips) {
        this.syncTrackClips(track, true);
      }
      if (track.fx) {
        this.hooks.updateTrackFx(track.id, track.fx);
      }
      // Unconditionally sync devices even when devices becomes [] (e.g. Revert All / Undo)
      this.graph.updateTrackDevices(track.id, track.devices ?? []);
      const trackBlobs =
        track.clips.find((c) => Array.isArray(c.pitchBlobs) && c.pitchBlobs.length > 0)?.pitchBlobs ??
        track.pitchBlobs;
      const pitchDev = (track.devices ?? []).find((d) => d.kind === 'pitch');
      if (pitchDev && trackBlobs && trackBlobs.length > 0) {
        void this.ctx.host.setPitchBlobs(track.id, pitchDev.id, trackBlobs);
      }
      if (track.bus) {
        this.graph.updateTrackBus(track.id, track.bus);
      }
      if (track.spatial) {
        this.graph.updateTrackSpatial(track.id, track.spatial);
      }

      const hadSculpt = [...this.clipLoads.values()].some(
        (e) =>
          e.trackId === track.id &&
          (e.sculptMode === 'js' ||
            e.sculptMode === 'wasm' ||
            (e.sculpt !== undefined && !isIdentityWaveSculpt(e.sculpt))),
      );
      const hasSculptNow =
        !isIdentityWaveSculpt(track.sculpt) ||
        track.clips.some((c) => !isIdentityWaveSculpt(c.sculpt)) ||
        (track.id !== 'master' &&
          Boolean(getTrackOwnSculpt(tracks.find((t) => t.id === 'master')))) ||
        (track.id === 'master' &&
          this.ctx.session
            .getState()
            .sectionEdits.some((e) => Boolean(e.sculpt && !isIdentityWaveSculpt(e.sculpt))));
      if (hasSculptNow || hadSculpt !== hasSculptNow) {
        this.applyTrackSculpt(track.id);
      }
    }

    const sessionState = this.ctx.session.getState();
    if (sessionState.auxReturns) {
      this.graph.syncAuxReturns(sessionState.auxReturns);
    }
    // Single atomic mixer + master-placements batch for all tracks (eliminates O(N^2) mixer posts)
    this.lastMasterSegmentsKey = '';
    this.hooks.updateTrackMixer('master');
    if (!this.ctx.offline) {
      void this.startBackgroundStemPreload();
    }
  }

  public computeMasterOriginalsPlacements(): { changed: boolean; placements: ClipPlacement[] } | null {
    const nodes = this.graph.getTrackNodes('master');
    if (!nodes) return null;

    const state = this.ctx.session.getState();
    const master = state.tracks.find((track) => track.id === 'master');
    const extendClips = getExtendClips(state);
    const layout = masterArrangement(state.duration, extendClips, master?.clips);

    const audition = this.hooks.getAuditionFilter();
    const { masterMutedForOriginals: muted } = resolveAudibleTracks(state, audition, this.graph.trackNodes.keys());
    const isAuditioningMaster = Boolean(audition.auditionLayerIds && audition.auditionLayerIds.includes('master'));
    const activeOriginals = state.originals.filter((region) => {
      const coveringOverlays = state.tracks.filter(
        (t) =>
          Boolean(t.activeTakeId) &&
          (t.clips ?? []).some((c) => c.startTime < region.end && c.startTime + c.duration > region.start),
      );
      if (coveringOverlays.length === 0) return true;
      return coveringOverlays.some((t) => !(t.mixer?.muted ?? t.muted) && t.mounted !== false);
    });
    const regions = isAuditioningMaster ? [] : mergeIntervals(activeOriginals);
    const playhead = this.ctx.host.getPlayhead();
    const targetGate = muted || regions.some((region) => playhead >= region.start && playhead < region.end) ? 0 : 1;
    nodes.sourceGain = targetGate;

    // Gate master's OWN clip placements (sample-accurately carving out `originals` intervals & muting
    // master clip when another track is soloed/auditioned) while keeping the Master summing bus open!
    let basePlacements: ClipPlacement[] = [];
    if (!muted) {
      if (extendClips.length > 0) {
        const masterClipById = new Map((master?.clips ?? []).map((c) => [c.id, c]));
        const fallbackClip = master?.clips[0];
        basePlacements = layout.segments
          .map((seg) => {
            const srcClip = (seg.id ? masterClipById.get(seg.id) : undefined) ?? fallbackClip;
            if (srcClip?.muted) return null;
            const cid = srcClip?.id ?? seg.id ?? 'clip-master';
            const clipKey = `master:${cid}`;
            const meta = this.ctx.host.uploadedClipMeta.get(clipKey);
            const rawDur = meta?.durationSec ?? 0;
            const effOffset = srcClip?.reversed
              ? computeReversedOffset(rawDur, seg.offset, seg.duration)
              : resolveOffset(rawDur, seg.offset);
            const segShiftSec = Math.max(0, seg.offset - (srcClip?.offset ?? 0));
            const shiftedEnv =
              srcClip?.gainEnvelope && srcClip.gainEnvelope.length > 0
                ? shiftGainEnvelopeForSegment(srcClip.gainEnvelope, segShiftSec)
                : undefined;
            const segAnchors = this.resolvePlacementAnchors('master', cid, srcClip?.anchors);
            return {
              clipKey,
              clipId: cid,
              startSec: seg.startTime,
              offsetSec: effOffset,
              durationSec: seg.duration,
              gain: nodes.makeupGain,
              ...(srcClip?.fadeIn !== undefined ? { fadeInSec: srcClip.fadeIn } : {}),
              ...(srcClip?.fadeOut !== undefined ? { fadeOutSec: srcClip.fadeOut } : {}),
              ...(srcClip?.fadeCurve !== undefined ? { fadeCurve: srcClip.fadeCurve } : {}),
              ...(srcClip?.fadeInShape !== undefined ? { fadeInShape: srcClip.fadeInShape } : {}),
              ...(srcClip?.fadeInBend !== undefined ? { fadeInBend: srcClip.fadeInBend } : {}),
              ...(srcClip?.fadeOutShape !== undefined ? { fadeOutShape: srcClip.fadeOutShape } : {}),
              ...(srcClip?.fadeOutBend !== undefined ? { fadeOutBend: srcClip.fadeOutBend } : {}),
              ...(srcClip?.gainDb !== undefined ? { gainDb: srcClip.gainDb } : {}),
              ...(srcClip?.pan !== undefined ? { pan: srcClip.pan } : {}),
              ...(srcClip?.warpMode !== undefined ? { warpMode: srcClip.warpMode } : {}),
              ...(srcClip?.warpMarkers && srcClip.warpMarkers.length > 0 ? { warpMarkers: srcClip.warpMarkers } : {}),
              ...(segAnchors && segAnchors.length > 0 ? { anchors: segAnchors } : {}),
              ...(segShiftSec > 1e-6 ? { envShiftSec: segShiftSec } : {}),
              ...(shiftedEnv && shiftedEnv.length > 0 ? { gainEnvelope: shiftedEnv } : {}),
              ...(srcClip?.devices && srcClip.devices.length > 0 ? { devices: srcClip.devices } : {}),
            } as ClipPlacement;
          })
          .filter((p): p is ClipPlacement => p !== null);
      } else {
        basePlacements = this.buildTrackPlacements('master');
      }
    }

    const effectivePlacements =
      regions.length > 0
        ? basePlacements.flatMap((p) => subtractRegionsFromPlacement(p, regions))
        : basePlacements;

    const uploadedReady =
      effectivePlacements.length === 0 ||
      effectivePlacements.every((p) => this.ctx.host.isClipUploaded(p.clipKey));
    const segKey = JSON.stringify({
      muted,
      uploadedReady,
      placements: effectivePlacements,
    });

    const changed =
      segKey !== this.lastMasterSegmentsKey &&
      (effectivePlacements.length > 0 || this.lastMasterPlacementCount > 0);
    if (changed && uploadedReady) {
      this.lastMasterSegmentsKey = segKey;
      this.lastMasterPlacementCount = effectivePlacements.length;
    }
    return { changed, placements: effectivePlacements };
  }

  public syncOriginals(): void {
    const nodes = this.graph.getTrackNodes('master');
    if (!nodes) return;
    const plan = this.computeMasterOriginalsPlacements();
    if (!plan) return;
    if (plan.changed) {
      const state = this.ctx.session.getState();
      const { masterBusMuted } = resolveAudibleTracks(
        state,
        this.hooks.getAuditionFilter(),
        this.graph.trackNodes.keys(),
      );
      const effectiveVolume = masterBusMuted ? 0 : nodes.volumeLinear;
      this.ctx.host.batchTrackMixers(
        [{ trackId: 'master', mixer: { volume: effectiveVolume, pan: nodes.pan, mute: masterBusMuted } }],
        { placements: [{ trackId: 'master', placements: plan.placements }] },
      );
      nodes.lastSentMixer = {
        volume: effectiveVolume,
        pan: nodes.pan,
        mute: masterBusMuted,
        solo: nodes.solo,
      };
    }
  }

  public refreshSculptForAbCompare(): void {
    const state = this.ctx.session.getState();
    const hasSectionSculpt = state.sectionEdits.some((e) => e.sculpt && !isIdentityWaveSculpt(e.sculpt));
    const sculptedTrackIds = new Set<string>();
    for (const track of state.tracks) {
      if (
        (track.sculpt && !isIdentityWaveSculpt(track.sculpt)) ||
        track.clips.some((c) => c.sculpt && !isIdentityWaveSculpt(c.sculpt))
      ) {
        sculptedTrackIds.add(track.id);
      }
    }
    for (const entry of this.clipLoads.values()) {
      if (entry.sculptMode === 'js' || entry.sculptMode === 'wasm') {
        sculptedTrackIds.add(entry.trackId);
      }
    }
    if (hasSectionSculpt) sculptedTrackIds.add('master');
    for (const id of sculptedTrackIds) {
      this.flushTrackSculpt(id);
    }
  }

  private getAffectedSculptEntries(trackId: string, clipId?: string): ClipLoadEntry[] {
    const matched: ClipLoadEntry[] = [];
    for (const entry of this.clipLoads.values()) {
      if (trackId === 'master') {
        if (entry.trackId !== 'master') {
          const entryNodes = this.graph.getTrackNodes(entry.trackId);
          if (!entryNodes || entryNodes.muted) continue;
        } else if (clipId && entry.clipId !== clipId) {
          continue;
        }
      } else {
        if (entry.trackId !== trackId) continue;
        if (clipId && entry.clipId !== clipId) continue;
      }
      matched.push(entry);
    }
    return matched;
  }

  private flushTrackSculpt(trackId: string, clipId?: string, dirtyRange?: [number, number]): void {
    const state = this.ctx.session.getState();
    const entries = this.getAffectedSculptEntries(trackId, clipId);
    const placementSyncTracks = new Set<string>();

    for (const entry of entries) {
      const key = `${entry.trackId}:${entry.clipId}`;
      const storeClip = state.tracks
        .find((t) => t.id === entry.trackId)
        ?.clips.find((c) => c.id === entry.clipId);
      const isReversed = Boolean(storeClip?.reversed);
      const effSculpt = this.getEffectiveClipSculpt(entry.trackId, entry.clipId);
      const hasActive = Boolean(effSculpt && !isIdentityWaveSculpt(effSculpt));
      const useNativeWasm = hasActive && canUseNativeWasmSculpt(effSculpt);
      const nextMode: 'flat' | 'wasm' | 'js' = !hasActive ? 'flat' : useNativeWasm ? 'wasm' : 'js';

      // Instant <1ms native WASM placement.anchors fast path (or flat-from-WASM reset):
      // Raw PCM is already resident in WASM — update placement anchors without re-rendering or re-uploading PCM.
      if (
        (nextMode === 'wasm' || nextMode === 'flat') &&
        entry.sculptMode !== 'js' &&
        Boolean(entry.reversed) === isReversed &&
        (!this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key))
      ) {
        entry.sculpt = effSculpt;
        entry.sculptMode = nextMode;
        entry.sculptedBuffer = undefined;
        entry.sculptedWindowKey = undefined;
        placementSyncTracks.add(entry.trackId);
        continue;
      }

      const buf = getCachedDecodedAudioBuffer(entry.url) ?? storeClip?.buffer;
      if (buf) {
        this.attachClipPlayer(
          entry.trackId,
          entry.clipId,
          buf,
          entry.startTime,
          entry.offset,
          entry.duration,
          nextMode === 'js' ? dirtyRange : undefined,
        );
      } else if (nextMode === 'wasm' || nextMode === 'flat') {
        entry.sculpt = effSculpt;
        entry.sculptMode = nextMode;
        placementSyncTracks.add(entry.trackId);
      }
    }

    for (const tid of placementSyncTracks) {
      this.syncPlacementsToHost(tid);
    }

    if (trackId !== 'master') {
      this.hooks.updateTrackMixer(trackId);
    } else {
      this.lastMasterSegmentsKey = '';
      this.syncOriginals();
    }
  }

  public applyTrackSculpt(trackId: string, clipId?: string, dirtyRange?: [number, number]): void {
    const timerKey = `${trackId}:${clipId ?? '*'}`;
    if (dirtyRange) {
      const existing = this.sculptDirtyRanges.get(timerKey);
      if (existing === undefined) {
        this.sculptDirtyRanges.set(timerKey, [dirtyRange[0], dirtyRange[1]]);
      } else if (existing !== null) {
        this.sculptDirtyRanges.set(timerKey, [
          Math.min(existing[0], dirtyRange[0]),
          Math.max(existing[1], dirtyRange[1]),
        ]);
      }
    } else {
      this.sculptDirtyRanges.set(timerKey, null);
    }

    const prevTimer = this.sculptTimers.get(timerKey);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.sculptTimers.delete(timerKey);
    }

    const affected = this.getAffectedSculptEntries(trackId, clipId);
    const canFlushImmediately =
      this.ctx.offline ||
      affected.every((entry) => {
        const effSculpt = this.getEffectiveClipSculpt(entry.trackId, entry.clipId);
        return !effSculpt || isIdentityWaveSculpt(effSculpt) || canUseNativeWasmSculpt(effSculpt);
      });

    if (canFlushImmediately) {
      const range = this.sculptDirtyRanges.get(timerKey) ?? undefined;
      this.sculptDirtyRanges.delete(timerKey);
      this.flushTrackSculpt(trackId, clipId, range);
      return;
    }

    this.sculptTimers.set(
      timerKey,
      setTimeout(() => {
        this.sculptTimers.delete(timerKey);
        const range = this.sculptDirtyRanges.get(timerKey) ?? undefined;
        this.sculptDirtyRanges.delete(timerKey);
        this.flushTrackSculpt(trackId, clipId, range);
      }, 40),
    );
  }

  public clearTrackClips(trackId: string): void {
    for (const [key] of [...this.clipLoads.entries()]) {
      if (key.startsWith(`${trackId}:`)) {
        this.clipLoads.delete(key);
        this.loading.delete(key);
        this.preloadingClips.delete(key);
        this.preloadingClipUrls.delete(key);
        this.pendingUploadBuffers.delete(key);
        this.ctx.host.removeClip(key);
      }
    }
    for (const key of [...this.preloadingClips.keys()]) {
      if (key.startsWith(`${trackId}:`)) {
        this.preloadingClips.delete(key);
        this.preloadingClipUrls.delete(key);
      }
    }
    for (const key of [...this.pendingUploadBuffers.keys()]) {
      if (key.startsWith(`${trackId}:`)) {
        this.pendingUploadBuffers.delete(key);
      }
    }
    const nodes = this.graph.getTrackNodes(trackId);
    if (nodes?.players) {
      for (const h of nodes.players.values()) h.disposed = true;
      nodes.players.clear();
      this.ctx.host.setTrackPlacements(trackId, []);
    }
  }

  public clearTrackSigs(trackId: string): void {
    this.lastSyncedClipSig.delete(trackId);
    this.lastSyncedFxSig.delete(trackId);
    this.lastSyncedMixerSig.delete(trackId);
    this.lastSyncedSculptSig.delete(trackId);
  }

  public reset(clearImmutableCaches = false): void {
    for (const timer of this.sculptTimers.values()) clearTimeout(timer);
    this.sculptTimers.clear();
    this.sculptDirtyRanges.clear();
    this.loading.clear();
    this.preloadingClips.clear();
    this.preloadingClipUrls.clear();
    this.urlUpgrades.clear();
    this.clipLoads.clear();
    this.pendingUploadBuffers.clear();
    this.lastSyncedClipSig.clear();
    this.lastSyncedFxSig.clear();
    this.lastSyncedMixerSig.clear();
    this.lastSyncedSculptSig.clear();
    this.lastMasterSegmentsKey = '';
    this.lastMasterPlacementCount = 0;
    this.preloadAgain = false;
    abortBackgroundAudioFetches(true);
    if (clearImmutableCaches) {
      clearMemoryAudioCaches();
    }
  }
}
