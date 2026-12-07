import * as Tone from 'tone';
import {
  isIdentityWaveSculpt,
  isRangeCoveredByIntervals,
  isSectionEditModified,
  isTrackFxModified,
  isTrackMixerModified,
  mergeIntervals,
  type WaveSculptState,
} from '../types';
import { masterArrangement } from '../takes';
import { encodeWavBlob as encodeAudioWavBlob } from '../../audio/decode';
import { getDecodedAudioBuffer } from '../../audio/fetch';
import { computeMakeupGain, resolveOffset } from '../../audio/measure';
import {
  applyWaveSculptToAudioBuffer,
  composeWaveSculpts,
  getTrackOwnSculpt,
} from '../../audio/sculpt';
import { EngineContext, type Session } from './context';
import { TrackGraph } from './graph';
import { SectionController } from './sections';
import { SynthController } from './synths';
import { getExtendClips, safeDisposePlayer } from './clips';

export class RenderController {
  private renderQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ctx: EngineContext,
    private readonly onPauseTransport: () => void,
  ) {}

  public encodeWavBlob(
    channels: Float32Array[],
    sampleRate: number,
    numSamples: number,
    floating = false,
  ): Blob {
    return encodeAudioWavBlob(channels, sampleRate, numSamples, floating);
  }

  public async extractAudioSection(
    audioUrl: string,
    startTime: number,
    endTime: number,
  ): Promise<{ blobUrl: string; duration: number }> {
    const audioBuffer = await getDecodedAudioBuffer(audioUrl, 'high');

    const safeStart = Math.max(0, Math.min(startTime, audioBuffer.duration));
    const safeEnd = Math.max(safeStart + 0.05, Math.min(endTime, audioBuffer.duration));
    const duration = safeEnd - safeStart;

    const sampleRate = audioBuffer.sampleRate;
    const startSample = Math.floor(safeStart * sampleRate);
    const endSample = Math.floor(safeEnd * sampleRate);
    const numSamples = Math.max(1, endSample - startSample);
    const numChannels = audioBuffer.numberOfChannels;

    const channels: Float32Array[] = [];
    for (let c = 0; c < numChannels; c++) {
      channels.push(audioBuffer.getChannelData(c).slice(startSample, endSample));
    }

    const wavBlob = this.encodeWavBlob(channels, sampleRate, numSamples);
    const blobUrl = URL.createObjectURL(wavBlob);
    return { blobUrl, duration };
  }

  public render(trackIds: string[], duration: number, commit = false, startTime = 0): Promise<Blob> {
    const task = this.renderQueue.then(
      () => this.executeRender(trackIds, duration, commit, startTime),
      () => this.executeRender(trackIds, duration, commit, startTime),
    );
    this.renderQueue = task.catch(() => {});
    return task;
  }

  private async executeRender(
    trackIds: string[],
    duration: number,
    commit = false,
    startTime = 0,
  ): Promise<Blob> {
    if (!trackIds.length || !Number.isFinite(duration) || duration <= 0) {
      throw new Error('Select reference lanes with a valid duration');
    }

    const state = this.ctx.session.getState();
    const tracks = trackIds.map((id) => {
      const track = state.tracks.find((t) => t.id === id);
      if (!track) throw new Error('A reference lane is unavailable');
      return structuredClone(track);
    });

    this.onPauseTransport();
    const original = Tone.getContext();
    const buffers = new Map<string, AudioBuffer>();
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (buffers.has(clip.url)) continue;
        buffers.set(clip.url, await getDecodedAudioBuffer(clip.url, 'high'));
      }
    }

    const sampleRate = buffers.values().next().value?.sampleRate || original.sampleRate || 44100;
    const context = new Tone.OfflineContext(2, duration, sampleRate);

    // Freeze session state for isolated offline render (immune to live UI mutations)
    const snapshotSession: Session = {
      getState: () => state,
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    };
    const offlineCtx = new EngineContext(true, commit, snapshotSession);
    const offlineGraph = new TrackGraph(offlineCtx);
    const offlineSections = new SectionController(offlineCtx, offlineGraph);
    const offlineSynths = new SynthController(offlineCtx, {
      getTrackNodes: (id) => offlineGraph.getTrackNodes(id),
      hasTrackNodes: (id) => offlineGraph.hasTrackNodes(id),
      getOrCreateTrackNodes: (t) => offlineGraph.getOrCreateTrackNodes(t),
      syncTrackFxChain: (nodes, fx, force) => offlineGraph.syncTrackFxChain(nodes as any, fx, force),
      init: async () => {},
    });

    const solo = state.tracks.some((track) => track.solo);
    const activeSectionEdits = state.sectionEdits.filter(
      (e) => isSectionEditModified(e) && e.region.end > e.region.start + 0.01,
    );
    let composedSectionSculpt: WaveSculptState | undefined;
    for (const edit of activeSectionEdits) {
      if (edit.sculpt && !isIdentityWaveSculpt(edit.sculpt)) {
        composedSectionSculpt = composeWaveSculpts(composedSectionSculpt, edit.sculpt);
      }
    }

    const masterTrackForRef = state.tracks.find((t) => t.id === 'master');
    const masterRefUrl = masterTrackForRef?.originalUrl ?? masterTrackForRef?.clips[0]?.url;
    let masterRefBuf = masterRefUrl ? buffers.get(masterRefUrl) : undefined;
    if (
      !masterRefBuf &&
      masterRefUrl &&
      tracks.some((t) => t.activeTakeId && t.id === t.activeTakeId && !t.id.startsWith('paste-'))
    ) {
      masterRefBuf = await getDecodedAudioBuffer(masterRefUrl, 'high');
    }

    const trackIdSet = new Set(trackIds);

    try {
      Tone.setContext(context);
      context.transport.bpm.value = state.bpm;

      for (const track of tracks) {
        const nodes = offlineGraph.getOrCreateTrackNodes(track);
        offlineGraph.updateTrackFx(track.id, track.fx);
        nodes.volume.mute = track.id === 'master' || commit ? false : track.muted || (solo && !track.solo);

        if (
          track.activeTakeId &&
          track.id === track.activeTakeId &&
          !track.id.startsWith('paste-') &&
          nodes.makeupGain &&
          masterRefBuf &&
          track.clips[0]
        ) {
          const takeBuf = buffers.get(track.clips[0].url);
          nodes.makeupGain.gain.value = computeMakeupGain(
            takeBuf,
            masterRefBuf,
            track.clips[0].startTime,
            track.clips[0].offset,
            track.clips[0].duration,
          );
        }

        if (commit && track.id === 'master') {
          const masterWholeModified = isTrackFxModified(track) || isTrackMixerModified(track);
          if (!masterWholeModified) {
            if (activeSectionEdits.length > 0) {
              nodes.dryGate?.disconnect();
              nodes.dryGate?.connect(offlineCtx.ensureMasterBus());
              offlineSections.syncSectionEdits(activeSectionEdits);
            } else {
              nodes.input.disconnect();
              nodes.input.connect(offlineCtx.ensureMasterBus());
            }
          } else if (activeSectionEdits.length > 0) {
            offlineSections.syncSectionEdits(activeSectionEdits);
          }
        } else if (commit && track.id !== 'master' && !isTrackFxModified(track) && !isTrackMixerModified(track)) {
          nodes.makeupGain?.disconnect();
          nodes.makeupGain?.connect(offlineCtx.ensureMasterBus());
        } else if (!commit && track.id === 'master' && activeSectionEdits.length > 0) {
          offlineSections.syncSectionEdits(activeSectionEdits);
        }

        let masterSilentForRender = false;
        if (track.id === 'master') {
          const muted = commit ? Boolean(track.muted) : track.muted || (solo && !track.solo);
          const mutedMasterRanges = mergeIntervals(state.originals);
          masterSilentForRender = muted || isRangeCoveredByIntervals(mutedMasterRanges, startTime, duration);
          const gate = nodes.source ?? nodes.input;
          if (masterSilentForRender) {
            gate.gain.setValueAtTime(0, 0);
          } else {
            const mutedAtZero = mutedMasterRanges.some((r) => r.start <= 0.002 && r.end > 0.002);
            gate.gain.setValueAtTime(mutedAtZero ? 0 : 1, 0);
            const boundaries = [...new Set(mutedMasterRanges.flatMap((r) => [r.start, r.end]))]
              .filter((t) => t > 0.002)
              .sort((a, b) => a - b);
            for (const time of boundaries) {
              const isMutedAtBoundary = mutedMasterRanges.some((r) => time >= r.start - 0.001 && time < r.end - 0.001);
              gate.gain.setValueAtTime(isMutedAtBoundary ? 0 : 1, time);
            }
          }
        }
        if (masterSilentForRender) continue;

        const extendClips = track.id === 'master' ? getExtendClips(state, trackIdSet) : [];
        const masterSegs =
          track.id === 'master' && extendClips.length > 0
            ? masterArrangement(state.duration, extendClips).segments
            : null;

        if (masterSegs && masterSegs.length > 1 && track.clips[0]) {
          const clip = track.clips[0];
          const ownSculpt =
            clip.sculpt && !isIdentityWaveSculpt(clip.sculpt)
              ? clip.sculpt
              : track.sculpt && !isIdentityWaveSculpt(track.sculpt)
                ? track.sculpt
                : undefined;
          const clipSculpt = composeWaveSculpts(ownSculpt, composedSectionSculpt);
          const rawBuf = buffers.get(clip.url)!;
          const effectiveBuf =
            clipSculpt && !isIdentityWaveSculpt(clipSculpt)
              ? applyWaveSculptToAudioBuffer(rawBuf, clipSculpt)
              : rawBuf;
          masterSegs.forEach((seg, idx) => {
            const player = new Tone.Player(effectiveBuf);
            player.connect(nodes.source ?? nodes.input);
            nodes.players.set(`${clip.id}-${idx}`, player);
            player.sync().start(seg.startTime, seg.offset, seg.duration);
          });
        } else {
          const masterSculpt = getTrackOwnSculpt(masterTrackForRef);
          for (const clip of track.clips) {
            const ownSculpt =
              clip.sculpt && !isIdentityWaveSculpt(clip.sculpt)
                ? clip.sculpt
                : track.sculpt && !isIdentityWaveSculpt(track.sculpt)
                  ? track.sculpt
                  : undefined;
            const clipSculpt =
              track.id === 'master'
                ? composeWaveSculpts(ownSculpt, composedSectionSculpt)
                : composeWaveSculpts(masterSculpt, ownSculpt);
            const rawBuf = buffers.get(clip.url)!;
            const effectiveBuf =
              clipSculpt && !isIdentityWaveSculpt(clipSculpt)
                ? applyWaveSculptToAudioBuffer(rawBuf, clipSculpt)
                : rawBuf;
            const player = new Tone.Player(effectiveBuf);
            player.connect(nodes.source ?? nodes.input);
            nodes.players.set(clip.id, player);
            const effectiveOffset = resolveOffset(effectiveBuf?.duration ?? 0, clip.offset);
            player.sync().start(clip.startTime, effectiveOffset, clip.duration);
          }
        }
        offlineSynths.scheduleTrack(track);
      }

      context.transport.start(0);
      await Promise.all([
        ...[...offlineGraph.trackNodes.values()].map((nodes) => nodes.reverb?.ready),
        ...[...offlineSections.sectionNodesMap.values()].map((sec) => sec.reverb?.ready),
      ]);

      const result = await context.render();
      const startSample =
        startTime > 0 ? Math.max(0, Math.min(result.length, Math.round(startTime * result.sampleRate))) : 0;
      const numSamples = result.length - startSample;
      const channels = Array.from({ length: result.numberOfChannels }, (_, index) => {
        const data = result.getChannelData(index);
        return startSample > 0 ? data.subarray(startSample) : data;
      });
      if (!channels.some((channel) => channel.some((value) => Math.abs(value) > 0))) {
        throw new Error('Selected reference lanes contain no audible sound');
      }
      return this.encodeWavBlob(channels, result.sampleRate, numSamples, commit);
    } finally {
      offlineSections.disposeSectionNodes(context.transport);
      for (const id of [...offlineGraph.trackNodes.keys()]) {
        offlineSynths.clearTrackSchedules(id, context.transport);
        const nodes = offlineGraph.getTrackNodes(id);
        if (nodes) {
          nodes.players.forEach((p) => safeDisposePlayer(p));
          nodes.players.clear();
        }
        offlineGraph.disposeTrackNodes(id);
      }
      offlineCtx.disposeMasterBus();
      Tone.setContext(original);
      context.dispose();
    }
  }
}
