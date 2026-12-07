import * as Tone from 'tone';
import {
  isIdentityWaveSculpt,
  mergeIntervals,
  type DAWTrack,
  type WaveSculptState,
} from '../types';
import { masterArrangement } from '../takes';
import {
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
  buffer?: AudioBuffer;
  sculpt?: WaveSculptState;
  promise: Promise<void>;
}

export interface ClipControllerHooks {
  init: () => Promise<void>;
  loadClip: (trackId: string, clipId: string, url: string, startTime: number, offset?: number, duration?: number) => Promise<void>;
  getAuditionFilter: () => AuditionFilter;
  updateTrackMixer: (trackId: string, volumeOrMixer?: any) => void;
  updateTrackFx: (trackId: string, fx: any) => void;
  scheduleTrack: (track: DAWTrack) => void;
  disposeTrack: (trackId: string) => void;
}

export function cleanStaleActiveSources(player: Tone.Player): void {
  const activeSources: Set<any> | undefined = (player as any)._activeSources;
  if (activeSources && typeof activeSources.forEach === 'function') {
    for (const src of [...activeSources]) {
      if (src && src._startTime === -1) {
        try {
          src.dispose?.();
        } catch {}
        activeSources.delete(src);
      }
    }
  }
}

export function safeDisposePlayer(player?: Tone.Player): void {
  if (!player) return;
  try {
    cleanStaleActiveSources(player);
    player.dispose();
  } catch {}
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

export class ClipController {
  public loading = new Map<string, Promise<void>>();
  public clipLoads = new Map<string, ClipLoadEntry>();
  public lastSyncedClipSig = new Map<string, string>();
  public lastSyncedFxSig = new Map<string, string>();
  public lastSyncedMixerSig = new Map<string, string>();
  public lastSyncedSculptSig = new Map<string, string>();
  public sculptWorkingBuffers = new Map<string, AudioBuffer>();
  public sculptTimers = new Map<string, ReturnType<typeof setTimeout>>();
  public sculptDirtyRanges = new Map<string, [number, number] | null>();
  public originalScheduleIds: number[] = [];
  public lastMasterSegmentsKey = '';

  constructor(
    private readonly ctx: EngineContext,
    private readonly graph: TrackGraph,
    private readonly hooks: ClipControllerHooks,
  ) {}

  public getClipAudioBuffer(trackId: string, clipId: string): AudioBuffer | undefined {
    return this.clipLoads.get(`${trackId}:${clipId}`)?.buffer;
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
    const masterClipEntry = this.clipLoads.get('master:clip-master');
    if (masterClipEntry?.buffer) return masterClipEntry.buffer;
    for (const [k, entry] of this.clipLoads.entries()) {
      if (k.startsWith('master:') && entry.buffer) return entry.buffer;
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
    if (!nodes?.makeupGain) return;
    const masterBuf = this.getMasterReferenceBuffer();
    if (!masterBuf) return;
    const firstClip = track.clips[0];
    if (!firstClip) return;
    const takeEntry = this.clipLoads.get(`${trackId}:${firstClip.id}`);
    const takeBuf = takeEntry?.buffer ?? getCachedDecodedAudioBuffer(firstClip.url) ?? undefined;
    if (!takeBuf) return;
    nodes.makeupGain.gain.value = computeMakeupGain(
      takeBuf,
      masterBuf,
      firstClip.startTime,
      firstClip.offset,
      firstClip.duration,
    );
  }

  private getOrCreateWorkingBuffer(key: string, source: AudioBuffer): AudioBuffer {
    const existing = this.sculptWorkingBuffers.get(key);
    if (
      existing &&
      existing !== source &&
      existing.numberOfChannels === source.numberOfChannels &&
      existing.length === source.length &&
      existing.sampleRate === source.sampleRate
    ) {
      return existing;
    }
    const created =
      typeof AudioBuffer === 'function'
        ? new AudioBuffer({
            numberOfChannels: source.numberOfChannels,
            length: source.length,
            sampleRate: source.sampleRate,
          })
        : Tone.getContext().rawContext.createBuffer(
            source.numberOfChannels,
            source.length,
            source.sampleRate,
          );
    for (let ch = 0; ch < source.numberOfChannels; ch++) {
      created.getChannelData(ch).set(source.getChannelData(ch));
    }
    this.sculptWorkingBuffers.set(key, created);
    return created;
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
    }
    const hasActiveSculpt = Boolean(sculpt && !isIdentityWaveSculpt(sculpt));
    if (!hasActiveSculpt) {
      this.sculptWorkingBuffers.delete(key);
    }
    const workingBuffer = hasActiveSculpt
      ? this.getOrCreateWorkingBuffer(key, audioBuffer)
      : null;
    const effectiveBuffer = workingBuffer
      ? applyWaveSculptToAudioBuffer(audioBuffer, sculpt, workingBuffer, dirtyRange)
      : audioBuffer;
    if (effectiveBuffer !== audioBuffer) {
      this.sculptWorkingBuffers.set(key, effectiveBuffer);
    }

    if (!this.ctx.isToneReady) return;

    const effectiveOffset = resolveOffset(effectiveBuffer?.duration ?? 0, offset);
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

    const existing = nodes.players.get(clipId);
    if (
      existing &&
      !(existing as any).disposed &&
      existing.buffer &&
      typeof existing.buffer.set === 'function'
    ) {
      const currentRawBuf =
        typeof (existing.buffer as any).get === 'function' ? (existing.buffer as any).get() : null;
      if (currentRawBuf !== effectiveBuffer) {
        existing.buffer.set(effectiveBuffer);
      }
      if (existing.buffer.loaded || (existing as any).loaded) {
        cleanStaleActiveSources(existing);
        try {
          existing.unsync();
        } catch {}
        existing.sync().start(startTime, effectiveOffset, duration);
        if (this.ctx.isToneReady && !this.ctx.offline && Tone.getTransport().state === 'started') {
          try {
            Tone.getTransport().seconds = Tone.getTransport().seconds;
          } catch {}
        }
      }
      if (trackId === 'master' && getExtendClips(this.ctx.session.getState()).length > 0) {
        this.lastMasterSegmentsKey = '';
        this.syncOriginals();
      }
      return;
    }

    safeDisposePlayer(existing);
    const player = new Tone.Player({ autostart: false });
    player.connect(nodes.source ?? nodes.input);
    nodes.players.set(clipId, player);
    if (player.buffer && typeof player.buffer.set === 'function') {
      player.buffer.set(effectiveBuffer);
    }
    if (!player.buffer || player.buffer.loaded || (player as any).loaded) {
      player.sync().start(startTime, effectiveOffset, duration);
      if (trackId === 'master' && getExtendClips(this.ctx.session.getState()).length > 0) {
        this.lastMasterSegmentsKey = '';
        this.syncOriginals();
      }
      if (this.ctx.isToneReady && !this.ctx.offline && Tone.getTransport().state === 'started') {
        try {
          Tone.getTransport().seconds = Tone.getTransport().seconds;
        } catch {}
      }
    }
  }

  public attachAllDecodedPlayers(): void {
    for (const [, entry] of this.clipLoads.entries()) {
      if (entry.buffer && !this.graph.getTrackNodes(entry.trackId)?.players.get(entry.clipId)?.loaded) {
        this.attachClipPlayer(entry.trackId, entry.clipId, entry.buffer, entry.startTime, entry.offset, entry.duration);
      }
    }
  }

  public ensureTrackClipsReady(track: DAWTrack, nodes: TrackAudioNodes | undefined): void {
    if (!Array.isArray(track.clips)) return;
    for (const clip of track.clips) {
      if (!clip.url) continue;
      const key = `${track.id}:${clip.id}`;
      const loaded = nodes?.players.get(clip.id)?.loaded;
      if (!loaded && !this.loading.has(key)) {
        void this.hooks.loadClip(track.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
      } else {
        const entry = this.clipLoads.get(key);
        const expectedSculpt = this.getEffectiveClipSculpt(track.id, clip.id);
        if (entry?.buffer && entry.sculpt !== expectedSculpt) {
          this.attachClipPlayer(track.id, clip.id, entry.buffer, entry.startTime, entry.offset, entry.duration);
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
        const loaded = loadedUrl === clip.url && this.graph.getTrackNodes(t.id)?.players.get(clip.id)?.loaded;
        if (!loaded && !this.loading.has(key)) {
          void this.hooks.loadClip(t.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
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
        const stalePlayer = existingNodes.players.get(clipId);
        if (stalePlayer) {
          safeDisposePlayer(stalePlayer);
          existingNodes.players.delete(clipId);
        }
      }
      this.sculptWorkingBuffers.delete(key);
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
      promise: Promise.resolve(),
    };
    entry.promise = Promise.resolve().then(async () => {
      if (project !== this.ctx.project || this.clipLoads.get(key) !== entry) return;
      if (typeof OfflineAudioContext === 'undefined') {
        await this.hooks.init();
        if (project !== this.ctx.project || this.clipLoads.get(key) !== entry) return;
        const nodes = this.graph.getOrCreateTrackNodes(trackId);
        const player = new Tone.Player({ autostart: false });
        player.connect(nodes.source ?? nodes.input);
        safeDisposePlayer(nodes.players.get(clipId));
        nodes.players.set(clipId, player);
        await player.load(url);
        if (project !== this.ctx.project || nodes.players.get(clipId) !== player) {
          safeDisposePlayer(player);
          return;
        }
        player.sync().start(startTime, offset, duration);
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
      entry.buffer = audioBuffer;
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
    const player = trackNode.players.get(clipId);
    if (player && player.loaded) {
      const effectiveOffset = resolveOffset(player.buffer?.duration ?? 0, offset);
      player.unsync();
      player.sync().start(startTime, effectiveOffset, duration);
      if (this.ctx.isToneReady && !this.ctx.offline && Tone.getTransport().state === 'started') {
        try {
          Tone.getTransport().seconds = Tone.getTransport().seconds;
        } catch {}
      }
    }
  }

  public syncTrackClips(track: DAWTrack, skipOriginals = false): void {
    const trackId = track.id;
    const clipsList = track.clips ?? [];
    const clipSig = clipsList
      .map((c) => `${c.id}|${c.url}|${c.startTime}|${c.offset}|${c.duration}`)
      .join(';');
    const nodes = this.graph.getTrackNodes(trackId);
    if (
      this.lastSyncedClipSig.get(trackId) === clipSig &&
      clipsList.every((c) => !c.url || Boolean(this.clipLoads.get(`${trackId}:${c.id}`)))
    ) {
      return;
    }

    const wantedIds = new Set(clipsList.map((c) => c.id));

    for (const [key, entry] of [...this.clipLoads.entries()]) {
      if (entry.buffer && entry.url) {
        setCachedDecodedAudioBuffer(entry.url, entry.buffer);
      }
      if (!key.startsWith(`${trackId}:`)) continue;
      const clipId = key.slice(trackId.length + 1);
      if (!wantedIds.has(clipId)) {
        this.clipLoads.delete(key);
        this.loading.delete(key);
        this.sculptWorkingBuffers.delete(key);
      }
    }

    if (nodes) {
      for (const [clipId, player] of [...nodes.players.entries()]) {
        if (!wantedIds.has(clipId)) {
          safeDisposePlayer(player);
          nodes.players.delete(clipId);
        }
      }
    }

    for (const clip of clipsList) {
      if (!clip.url) continue;
      const key = `${trackId}:${clip.id}`;
      const signature = JSON.stringify([clip.url, clip.startTime, clip.offset, clip.duration]);
      const existing = this.clipLoads.get(key);
      if (existing && existing.signature === signature && existing.buffer) {
        continue;
      }
      const sameUrlExisting = existing && existing.url === clip.url ? existing : undefined;
      if (existing && existing.url !== clip.url) {
        if (nodes) {
          const stalePlayer = nodes.players.get(clip.id);
          if (stalePlayer) {
            safeDisposePlayer(stalePlayer);
            nodes.players.delete(clip.id);
          }
        }
        this.clipLoads.delete(key);
        this.loading.delete(key);
        this.sculptWorkingBuffers.delete(key);
      }

      const cachedBuffer = sameUrlExisting?.buffer ?? getCachedDecodedAudioBuffer(clip.url);

      if (cachedBuffer) {
        setCachedDecodedAudioBuffer(clip.url, cachedBuffer);
        const entry: ClipLoadEntry = sameUrlExisting ?? {
          trackId,
          clipId: clip.id,
          url: clip.url,
          startTime: clip.startTime,
          offset: clip.offset,
          duration: clip.duration,
          signature,
          buffer: cachedBuffer,
          promise: Promise.resolve(),
        };
        entry.url = clip.url;
        entry.startTime = clip.startTime;
        entry.offset = clip.offset;
        entry.duration = clip.duration;
        entry.signature = signature;
        entry.buffer = cachedBuffer;
        this.clipLoads.set(key, entry);
        this.attachClipPlayer(trackId, clip.id, cachedBuffer, clip.startTime, clip.offset, clip.duration);
      } else {
        void this.hooks.loadClip(trackId, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
      }
    }

    this.lastSyncedClipSig.set(trackId, clipSig);

    if (trackId === 'master') {
      this.lastMasterSegmentsKey = '';
      if (!skipOriginals && this.ctx.isToneReady) {
        this.syncOriginals();
      }
    }

    if (!skipOriginals && this.ctx.isToneReady && !this.ctx.offline && Tone.getTransport().state === 'started') {
      try {
        Tone.getTransport().seconds = Tone.getTransport().seconds;
      } catch {}
    }
  }

  public syncAllTracks(tracks: DAWTrack[], bpm: number): void {
    // Undo/redo & snapshot restores must always push state to live audio nodes
    // even when a parameter returns to a previously synced signature after direct edits.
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
        const fxSig = JSON.stringify(track.fx);
        if (this.lastSyncedFxSig.get(track.id) !== fxSig) {
          this.lastSyncedFxSig.set(track.id, fxSig);
          this.hooks.updateTrackFx(track.id, track.fx);
        }
      }
      const mixerObj = track.mixer ?? {
        volume: track.volume,
        pan: track.pan,
        muted: track.muted,
        solo: track.solo,
      };
      const mixerSig = JSON.stringify([mixerObj.volume, mixerObj.pan, mixerObj.muted, mixerObj.solo, track.mounted]);
      if (this.lastSyncedMixerSig.get(track.id) !== mixerSig) {
        this.lastSyncedMixerSig.set(track.id, mixerSig);
        this.hooks.updateTrackMixer(track.id, mixerObj);
      }
      const sculptSig = JSON.stringify([track.sculpt ?? null, track.clips.map((c) => c.sculpt ?? null)]);
      const prevSculptSig = this.lastSyncedSculptSig.get(track.id);
      if (prevSculptSig !== sculptSig) {
        this.lastSyncedSculptSig.set(track.id, sculptSig);
        const hasSculptNow =
          !isIdentityWaveSculpt(track.sculpt) || track.clips.some((c) => !isIdentityWaveSculpt(c.sculpt));
        const hadSculptWorkingBuf = [...this.sculptWorkingBuffers.keys()].some((k) => k.startsWith(`${track.id}:`));
        if (hasSculptNow || hadSculptWorkingBuf || prevSculptSig !== undefined) {
          this.applyTrackSculpt(track.id);
        }
      }
    }
    this.syncOriginals();
    if (this.ctx.isToneReady && !this.ctx.offline && Tone.getTransport().state === 'started') {
      try {
        Tone.getTransport().seconds = Tone.getTransport().seconds;
      } catch {}
    }
  }

  public syncOriginals(): void {
    if (!this.ctx.isToneReady) return;
    const transport = Tone.getTransport();
    const nodes = this.graph.getTrackNodes('master');
    for (const id of this.originalScheduleIds) transport.clear(id);
    this.originalScheduleIds = [];
    if (!nodes) return;

    const state = this.ctx.session.getState();
    const master = state.tracks.find((track) => track.id === 'master');
    const extendClips = getExtendClips(state);
    const layout = masterArrangement(state.duration, extendClips, master?.clips);
    const segKey = JSON.stringify(layout.segments);
    const mainPlayer = nodes.players?.get('clip-master');

    if (extendClips.length === 0 && this.lastMasterSegmentsKey !== '') {
      this.lastMasterSegmentsKey = '';
      for (const [id, p] of [...nodes.players.entries()]) {
        if (id.startsWith('clip-master-seg-')) {
          safeDisposePlayer(p);
          nodes.players.delete(id);
        }
      }
      if (master) this.syncTrackClips(master);
    } else if (extendClips.length > 0 && mainPlayer?.loaded && segKey !== this.lastMasterSegmentsKey) {
      this.lastMasterSegmentsKey = segKey;
      for (const [id, p] of [...nodes.players.entries()]) {
        if (id.startsWith('clip-master-seg-')) {
          safeDisposePlayer(p);
          nodes.players.delete(id);
        }
      }
      const firstSeg = layout.segments[0];
      mainPlayer.unsync();
      if (firstSeg) {
        mainPlayer.sync().start(firstSeg.startTime, firstSeg.offset, firstSeg.duration);
      }
      for (let i = 1; i < layout.segments.length; i++) {
        const seg = layout.segments[i];
        const segPlayer = new Tone.Player(mainPlayer.buffer);
        segPlayer.connect(nodes.source ?? nodes.input);
        segPlayer.sync().start(seg.startTime, seg.offset, seg.duration);
        nodes.players.set(`clip-master-seg-${i}`, segPlayer);
      }
      if (!this.ctx.offline && transport.state === 'started') {
        try {
          transport.seconds = transport.seconds;
        } catch {}
      }
    }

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
    const gate = nodes.source ?? nodes.input;
    const targetGate =
      muted || regions.some((region) => transport.seconds >= region.start && transport.seconds < region.end) ? 0 : 1;
    const now = typeof Tone.now === 'function' ? Tone.now() : 0;
    try {
      (gate.gain as any).cancelScheduledValues?.(now);
      (gate.gain as any).setValueAtTime?.(targetGate, now);
    } catch {}
    gate.gain.value = targetGate;
    for (const region of regions) {
      this.originalScheduleIds.push(
        transport.schedule((time) => gate.gain.setValueAtTime(0, time), region.start),
      );
      this.originalScheduleIds.push(
        transport.schedule((time) => gate.gain.setValueAtTime(muted ? 0 : 1, time), region.end),
      );
    }
  }

  private flushTrackSculpt(trackId: string, clipId?: string, dirtyRange?: [number, number]): void {
    const tracks = this.ctx.session.getState().tracks;
    for (const t of tracks) {
      if (t.id !== trackId) continue;
      for (const c of t.clips ?? []) {
        if (clipId && c.id !== clipId) continue;
        const key = `${t.id}:${c.id}`;
        if (!this.clipLoads.has(key) && c.url) {
          void this.hooks.loadClip(t.id, c.id, c.url, c.startTime, c.offset, c.duration);
        }
      }
    }

    let updatedAny = false;
    for (const [, entry] of this.clipLoads.entries()) {
      if (trackId === 'master') {
        if (entry.trackId !== 'master') {
          const entryNodes = this.graph.getTrackNodes(entry.trackId);
          if (!entryNodes || entryNodes.volume.mute) continue;
        } else if (clipId && entry.clipId !== clipId) {
          continue;
        }
      } else {
        if (entry.trackId !== trackId) continue;
        if (clipId && entry.clipId !== clipId) continue;
      }
      if (entry.buffer) {
        this.attachClipPlayer(
          entry.trackId,
          entry.clipId,
          entry.buffer,
          entry.startTime,
          entry.offset,
          entry.duration,
          dirtyRange,
        );
        updatedAny = true;
      }
    }

    if (trackId !== 'master' && this.ctx.isToneReady) {
      this.hooks.updateTrackMixer(trackId);
    }

    if (updatedAny && this.ctx.isToneReady) {
      if (trackId === 'master') {
        this.lastMasterSegmentsKey = '';
        this.syncOriginals();
      }
      if (Tone.getTransport().state === 'started') {
        Tone.getTransport().seconds = Tone.getTransport().seconds;
      }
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

    if (this.sculptTimers.has(timerKey)) {
      return;
    }

    const timer = setTimeout(() => {
      this.sculptTimers.delete(timerKey);
      const coalescedRange = this.sculptDirtyRanges.get(timerKey);
      this.sculptDirtyRanges.delete(timerKey);
      this.flushTrackSculpt(trackId, clipId, coalescedRange ?? undefined);
    }, 45);
    this.sculptTimers.set(timerKey, timer);
  }

  public clearTrackClips(trackId: string): void {
    for (const [timerKey, timer] of this.sculptTimers.entries()) {
      if (timerKey.startsWith(`${trackId}:`)) {
        clearTimeout(timer);
        this.sculptTimers.delete(timerKey);
      }
    }
    for (const key of this.sculptDirtyRanges.keys()) {
      if (key.startsWith(`${trackId}:`)) {
        this.sculptDirtyRanges.delete(key);
      }
    }
    for (const key of this.sculptWorkingBuffers.keys()) {
      if (key.startsWith(`${trackId}:`)) {
        this.sculptWorkingBuffers.delete(key);
      }
    }
    for (const key of this.clipLoads.keys()) {
      if (key.startsWith(`${trackId}:`)) {
        this.clipLoads.delete(key);
        this.loading.delete(key);
      }
    }
    const nodes = this.graph.getTrackNodes(trackId);
    if (!nodes) return;
    nodes.players.forEach((p) => safeDisposePlayer(p));
    nodes.players.clear();
  }

  public clearTrackSigs(trackId: string): void {
    this.lastSyncedClipSig.delete(trackId);
    this.lastSyncedFxSig.delete(trackId);
    this.lastSyncedMixerSig.delete(trackId);
    this.lastSyncedSculptSig.delete(trackId);
  }

  public reset(): void {
    if (this.ctx.isToneReady) {
      const transport = Tone.getTransport?.();
      for (const id of this.originalScheduleIds) transport?.clear?.(id);
    }
    this.originalScheduleIds = [];
    this.lastMasterSegmentsKey = '';
    this.lastSyncedClipSig.clear();
    this.lastSyncedFxSig.clear();
    this.lastSyncedMixerSig.clear();
    this.lastSyncedSculptSig.clear();
    for (const timer of this.sculptTimers.values()) clearTimeout(timer);
    this.sculptTimers.clear();
    this.sculptDirtyRanges.clear();
    this.sculptWorkingBuffers.clear();
    this.loading.clear();
    this.clipLoads.clear();
    clearMemoryAudioCaches();
  }
}
