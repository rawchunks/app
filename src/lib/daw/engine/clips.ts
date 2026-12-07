import {
  isIdentityWaveSculpt,
  mergeIntervals,
  type DAWTrack,
  type WaveSculptState,
} from '../types';
import { masterArrangement } from '../takes';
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
  composeWaveSculpts,
  getTrackOwnSculpt,
} from '../../audio/sculpt';
import { stretchAudioBuffer } from '../stretch';
import type { ClipPlacement } from '../host';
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
  loaded: boolean;
  promise: Promise<void>;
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

function subtractRegionsFromPlacement(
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
  return pieces.map((seg) => ({
    ...p,
    startSec: seg.start,
    offsetSec: p.offsetSec + (seg.start - pStart),
    durationSec: seg.end - seg.start,
  }));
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
  public clipLoads = new Map<string, ClipLoadEntry>();
  private pendingUploadBuffers = new Map<string, PendingUploadEntry>();
  public lastSyncedClipSig = new Map<string, string>();
  public lastSyncedFxSig = new Map<string, string>();
  public lastSyncedMixerSig = new Map<string, string>();
  public lastSyncedSculptSig = new Map<string, string>();
  public sculptTimers = new Map<string, ReturnType<typeof setTimeout>>();
  public sculptDirtyRanges = new Map<string, [number, number] | null>();
  public lastMasterSegmentsKey = '';

  constructor(
    private readonly ctx: EngineContext,
    private readonly graph: TrackGraph,
    private readonly hooks: ClipControllerHooks,
  ) {}

  public getClipAudioBuffer(trackId: string, clipId: string): AudioBuffer | undefined {
    const entry = this.clipLoads.get(`${trackId}:${clipId}`);
    if (!entry) return undefined;
    return getCachedDecodedAudioBuffer(entry.url) ?? undefined;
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

  private buildTrackPlacements(trackId: string): ClipPlacement[] {
    const nodes = this.graph.getTrackNodes(trackId);
    if (!nodes?.players) return [];
    const placements: ClipPlacement[] = [];
    for (const [clipId, handle] of nodes.players.entries()) {
      if (handle.disposed || !handle.loaded) continue;
      const clipKey = `${trackId}:${clipId}`;
      const meta = this.ctx.host.uploadedClipMeta.get(clipKey);
      const effectiveOffset = resolveOffset(meta?.durationSec ?? 0, handle.offset);
      placements.push({
        clipKey,
        startSec: handle.startTime,
        offsetSec: effectiveOffset,
        durationSec: handle.duration ?? meta?.durationSec ?? 0,
        gain: nodes.makeupGain,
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
    const loadEntry = this.clipLoads.get(key);
    if (loadEntry) {
      loadEntry.sculpt = sculpt;
      loadEntry.loaded = true;
    }
    const hasActiveSculpt = Boolean(sculpt && !isIdentityWaveSculpt(sculpt));
    const effectiveBuffer = hasActiveSculpt
      ? applyWaveSculptToAudioBuffer(audioBuffer, sculpt, undefined, dirtyRange)
      : audioBuffer;

    const sculptHash = hasActiveSculpt ? JSON.stringify(sculpt) : 'flat';
    const url = loadEntry?.url ?? '';
    const uploadSig = `${url}|${effectiveBuffer.sampleRate}|${effectiveBuffer.numberOfChannels}|${effectiveBuffer.length}|${sculptHash}`;
    this.ctx.host.uploadClip(key, url, effectiveBuffer, uploadSig);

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
      disposed: false,
    });

    this.syncPlacementsToHost(trackId);
  }

  /**
   * Re-uploads all decoded / pending clips into the ready AudioWorklet and re-syncs placements
   * for every audible track. Guarantees zero silent playback when clips hydrated before init().
   */
  public reuploadAllClipsToHost(): void {
    const touchedTracks = new Set<string>();

    // 1. Flush any clips attached before worklet became ready (including direct attachClipPlayer calls)
    for (const [key, pending] of [...this.pendingUploadBuffers.entries()]) {
      const entry = this.clipLoads.get(key);
      const startTime = entry?.startTime ?? pending.startTime;
      const offset = entry?.offset ?? pending.offset;
      const duration = entry?.duration ?? pending.duration;
      this.attachClipPlayer(pending.trackId, pending.clipId, pending.buffer, startTime, offset, duration);
      touchedTracks.add(pending.trackId);
    }

    // 2. Verify every clipLoad entry is uploaded to host and its placements are synced
    const state = this.ctx.session.getState();
    for (const [key, entry] of [...this.clipLoads.entries()]) {
      const alreadyUploaded = this.ctx.host.isClipUploaded(key);
      const playerLoaded = Boolean(this.graph.getTrackNodes(entry.trackId)?.players.get(entry.clipId)?.loaded);
      if (!alreadyUploaded || !playerLoaded) {
        const cached = getCachedDecodedAudioBuffer(entry.url);
        if (cached) {
          this.attachClipPlayer(entry.trackId, entry.clipId, cached, entry.startTime, entry.offset, entry.duration);
          touchedTracks.add(entry.trackId);
        } else if (this.ctx.host.hasWorklet && !this.loading.has(key)) {
          const track = state.tracks.find((t) => t.id === entry.trackId);
          if (!track || !this.isTrackLazySkipped(track)) {
            this.clipLoads.delete(key);
            const player = this.graph.getTrackNodes(entry.trackId)?.players.get(entry.clipId);
            if (player) player.loaded = false;
            void this.hooks.loadClip(entry.trackId, entry.clipId, entry.url, entry.startTime, entry.offset, entry.duration);
          }
        }
      } else {
        touchedTracks.add(entry.trackId);
      }
    }

    // 3. Ensure every audible track's clips in session state are uploaded (or scheduled for load)
    const { audibleIds } = resolveAudibleTracks(
      state,
      this.hooks.getAuditionFilter(),
      this.graph.trackNodes.keys(),
    );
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
          const signature = JSON.stringify([clip.url, clip.startTime, clip.offset, clip.duration]);
          this.clipLoads.set(key, {
            trackId: track.id,
            clipId: clip.id,
            url: clip.url,
            startTime: clip.startTime,
            offset: clip.offset,
            duration: clip.duration,
            signature,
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
      if ((!loaded || !uploaded) && !this.loading.has(key)) {
        const cached = getCachedDecodedAudioBuffer(clip.url);
        if (cached && this.ctx.host.isReady) {
          this.attachClipPlayer(track.id, clip.id, cached, clip.startTime, clip.offset, clip.duration);
        } else {
          if (this.clipLoads.get(key)?.loaded) this.clipLoads.delete(key);
          void this.hooks.loadClip(track.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
        }
      } else {
        const entry = this.clipLoads.get(key);
        const expectedSculpt = this.getEffectiveClipSculpt(track.id, clip.id);
        const buf = entry ? getCachedDecodedAudioBuffer(entry.url) : null;
        if (entry && buf && entry.sculpt !== expectedSculpt) {
          this.attachClipPlayer(track.id, clip.id, buf, entry.startTime, entry.offset, entry.duration);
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
        if ((!playerLoaded || !uploaded) && !this.loading.has(key)) {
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

    if (this.loading.size === 0) return [];

    const result: Promise<void>[] = [];
    for (const [key, loadPromise] of this.loading.entries()) {
      const meta = this.clipLoads.get(key);
      const trackId = meta?.trackId ?? key.split(':')[0];
      if (audibleIds.has(trackId)) {
        if (meta?.url) {
          void fetchAudioArrayBuffer(meta.url, 'high').catch(() => {});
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
    const signature = JSON.stringify([url, startTime, offset, duration]);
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
      const priority =
        trackId === 'master' ||
        audition.auditionTrackId === trackId ||
        Boolean(audition.auditionLayerIds?.includes(trackId))
          ? 'high'
          : 'normal';

      const audioBuffer = await getDecodedAudioBuffer(url, priority);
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
      existing.signature = JSON.stringify([existing.url, startTime, offset, duration]);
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
    const clipSig = clipsList
      .map((c) => `${c.id}|${c.url}|${c.startTime}|${c.offset}|${c.duration}`)
      .join(';');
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

    for (const [key] of [...this.clipLoads.entries()]) {
      if (!key.startsWith(`${trackId}:`)) continue;
      const clipId = key.slice(trackId.length + 1);
      if (!wantedIds.has(clipId)) {
        this.clipLoads.delete(key);
        this.loading.delete(key);
        this.ctx.host.removeClip(key);
      }
    }

    if (nodes) {
      for (const [clipId, handle] of [...nodes.players.entries()]) {
        if (!wantedIds.has(clipId)) {
          handle.disposed = true;
          nodes.players.delete(clipId);
        }
      }
    }

    if (!lazySkip) {
      for (const clip of clipsList) {
        if (!clip.url) continue;
        const key = `${trackId}:${clip.id}`;
        const signature = JSON.stringify([clip.url, clip.startTime, clip.offset, clip.duration]);
        const existing = this.clipLoads.get(key);
        const alreadyUploaded = !this.ctx.host.hasWorklet || this.ctx.host.isClipUploaded(key);
        if (existing && existing.signature === signature && existing.loaded && alreadyUploaded) {
          continue;
        }
        if (existing && existing.url !== clip.url) {
          this.clipLoads.delete(key);
          this.loading.delete(key);
          this.pendingUploadBuffers.delete(key);
          this.ctx.host.removeClip(key);
        }

        const cachedBuffer = getCachedDecodedAudioBuffer(clip.url);
        if (cachedBuffer) {
          const entry: ClipLoadEntry = {
            trackId,
            clipId: clip.id,
            url: clip.url,
            startTime: clip.startTime,
            offset: clip.offset,
            duration: clip.duration,
            signature,
            loaded: true,
            promise: Promise.resolve(),
          };
          this.clipLoads.set(key, entry);
          this.attachClipPlayer(trackId, clip.id, cachedBuffer, clip.startTime, clip.offset, clip.duration);
        } else {
          void this.hooks.loadClip(trackId, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
        }
      }
    }

    this.lastSyncedClipSig.set(trackId, clipSig);

    if (trackId === 'master') {
      this.lastMasterSegmentsKey = '';
      if (!skipOriginals) {
        this.syncOriginals();
      }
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
      if (track.type === 'pianoroll' || track.type === 'sequencer' || track.type === 'strudel') {
        this.hooks.scheduleTrack(track);
      } else {
        this.syncTrackClips(track, true);
      }
      if (track.fx) {
        this.hooks.updateTrackFx(track.id, track.fx);
      }
      // Unconditionally sync devices even when devices becomes [] (e.g. Revert All / Undo)
      this.graph.updateTrackDevices(track.id, track.devices ?? []);
      if (track.bus) {
        this.graph.updateTrackBus(track.id, track.bus);
      }
      if (track.spatial) {
        this.graph.updateTrackSpatial(track.id, track.spatial);
      }
      const mixerObj = track.mixer ?? {
        volume: track.volume,
        pan: track.pan,
        muted: track.muted,
        solo: track.solo,
      };
      this.hooks.updateTrackMixer(track.id, mixerObj);

      const hasSculptNow =
        !isIdentityWaveSculpt(track.sculpt) || track.clips.some((c) => !isIdentityWaveSculpt(c.sculpt));
      if (hasSculptNow) {
        this.applyTrackSculpt(track.id);
      }
    }

    const masterEq = this.ctx.session.getState().masterEq;
    if (masterEq) {
      this.ctx.host.setMasterEq(masterEq);
    }
    this.syncOriginals();
  }

  public syncOriginals(): void {
    const nodes = this.graph.getTrackNodes('master');
    if (!nodes) return;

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
        const masterClipKey = master?.clips[0]?.id ? `master:${master.clips[0].id}` : 'master:clip-master';
        basePlacements = layout.segments.map((seg) => ({
          clipKey: masterClipKey,
          startSec: seg.startTime,
          offsetSec: seg.offset,
          durationSec: seg.duration,
          gain: nodes.makeupGain,
        }));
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

    if (segKey !== this.lastMasterSegmentsKey) {
      if (uploadedReady) {
        this.lastMasterSegmentsKey = segKey;
      }
      this.ctx.host.setTrackPlacements('master', effectivePlacements);
    }

    // Master bus fader ALWAYS remains at nodes.volumeLinear with mute: false so soloed stems,
    // auditioned tracks, synths, drums, and replacement takes pass through the master bus cleanly!
    this.ctx.host.setTrackMixer('master', {
      volume: nodes.volumeLinear,
      pan: nodes.pan,
      mute: false,
    });
  }

  private flushTrackSculpt(trackId: string, clipId?: string, dirtyRange?: [number, number]): void {
    for (const [, entry] of this.clipLoads.entries()) {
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
      const buf = getCachedDecodedAudioBuffer(entry.url);
      if (buf) {
        this.attachClipPlayer(
          entry.trackId,
          entry.clipId,
          buf,
          entry.startTime,
          entry.offset,
          entry.duration,
          dirtyRange,
        );
      }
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
    if (prevTimer) clearTimeout(prevTimer);

    if (this.ctx.offline) {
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
        this.pendingUploadBuffers.delete(key);
        this.ctx.host.removeClip(key);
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

  public reset(): void {
    for (const timer of this.sculptTimers.values()) clearTimeout(timer);
    this.sculptTimers.clear();
    this.sculptDirtyRanges.clear();
    this.loading.clear();
    this.clipLoads.clear();
    this.pendingUploadBuffers.clear();
    this.lastSyncedClipSig.clear();
    this.lastSyncedFxSig.clear();
    this.lastSyncedMixerSig.clear();
    this.lastSyncedSculptSig.clear();
    this.lastMasterSegmentsKey = '';
    abortBackgroundAudioFetches(true);
    clearMemoryAudioCaches();
  }
}
