import {
  isIdentityWaveSculpt,
  isRangeCoveredByIntervals,
  isSectionEditModified,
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
import type { EngineContext } from './context';
import { getExtendClips } from './clips';

/**
 * Pure 64-bit IEEE-754 headless offline renderer — zero Tone.js, never interrupts live audio playback.
 */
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

    if (commit) {
      this.onPauseTransport();
    }

    const buffers = new Map<string, AudioBuffer>();
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (!clip.url || buffers.has(clip.url)) continue;
        buffers.set(clip.url, await getDecodedAudioBuffer(clip.url, 'high'));
      }
    }

    const sampleRate = buffers.values().next().value?.sampleRate || this.ctx.host.sampleRate || 48000;
    const totalFrames = Math.max(1, Math.round(duration * sampleRate));
    const startFrame = Math.max(0, Math.min(totalFrames, Math.round(startTime * sampleRate)));
    const outFrames = Math.max(1, totalFrames - startFrame);

    // 64-bit IEEE-754 stereo summing bus
    const mixL = new Float64Array(outFrames);
    const mixR = new Float64Array(outFrames);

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

    const mutedMasterRanges = mergeIntervals(state.originals);
    const trackIdSet = new Set(trackIds);

    const sumClipBuffer = (
      buf: AudioBuffer,
      clipStartSec: number,
      clipOffsetSec: number,
      clipDurationSec: number,
      gainL: number,
      gainR: number,
      isMaster: boolean,
    ) => {
      const srcL = buf.getChannelData(0);
      const srcR = buf.numberOfChannels > 1 ? buf.getChannelData(1) : srcL;
      const effOff = resolveOffset(buf.duration, clipOffsetSec);
      const srcStartSample = Math.floor(effOff * buf.sampleRate);
      const clipEndSec = clipStartSec + clipDurationSec;
      const winStartSec = Math.max(startTime, clipStartSec);
      const winEndSec = Math.min(duration, clipEndSec);
      if (winEndSec <= winStartSec) return;

      const ratio = buf.sampleRate / sampleRate;
      const firstOut = Math.max(0, Math.floor((winStartSec - startTime) * sampleRate));
      const lastOut = Math.min(outFrames, Math.ceil((winEndSec - startTime) * sampleRate));

      for (let i = firstOut; i < lastOut; i++) {
        const timelineSec = startTime + i / sampleRate;
        if (isMaster && mutedMasterRanges.some((r) => timelineSec >= r.start && timelineSec < r.end)) {
          continue;
        }
        let secGain = 1;
        if (isMaster && activeSectionEdits.length > 0) {
          const hit = activeSectionEdits.find((e) => timelineSec >= e.region.start && timelineSec < e.region.end);
          if (hit) secGain = hit.volume ?? 1;
        }

        const relSec = timelineSec - clipStartSec;
        const srcIdx = Math.floor(srcStartSample + relSec * sampleRate * ratio);
        if (srcIdx < 0 || srcIdx >= srcL.length) continue;
        mixL[i] += srcL[srcIdx] * gainL * secGain;
        mixR[i] += srcR[srcIdx] * gainR * secGain;
      }
    };

    for (const track of tracks) {
      const isMuted = track.id === 'master'
        ? (commit ? Boolean(track.muted) : track.muted || (solo && !track.solo))
        : (commit ? false : track.muted || (solo && !track.solo));
      if (isMuted) continue;
      if (track.id === 'master' && isRangeCoveredByIntervals(mutedMasterRanges, startTime, duration)) {
        continue;
      }

      const vol = track.mixer?.volume ?? track.volume ?? 1.0;
      const pan = Math.max(-1, Math.min(1, track.mixer?.pan ?? track.pan ?? 0));
      const panAngle = ((pan + 1) * Math.PI) / 4;
      let makeup = 1.0;
      if (
        track.activeTakeId &&
        track.id === track.activeTakeId &&
        !track.id.startsWith('paste-') &&
        masterRefBuf &&
        track.clips[0]
      ) {
        const takeBuf = buffers.get(track.clips[0].url);
        makeup = computeMakeupGain(
          takeBuf,
          masterRefBuf,
          track.clips[0].startTime,
          track.clips[0].offset,
          track.clips[0].duration,
        );
      }

      const gainL = vol * makeup * Math.cos(panAngle) * Math.SQRT2;
      const gainR = vol * makeup * Math.sin(panAngle) * Math.SQRT2;

      const extendClips = track.id === 'master' ? getExtendClips(state, trackIdSet) : [];
      const masterSegs =
        track.id === 'master' && extendClips.length > 0
          ? masterArrangement(state.duration, extendClips).segments
          : null;

      if (masterSegs && masterSegs.length > 1 && track.clips[0]) {
        const clip = track.clips[0];
        const rawBuf = buffers.get(clip.url);
        if (!rawBuf) continue;
        const ownSculpt =
          clip.sculpt && !isIdentityWaveSculpt(clip.sculpt)
            ? clip.sculpt
            : track.sculpt && !isIdentityWaveSculpt(track.sculpt)
              ? track.sculpt
              : undefined;
        const clipSculpt = composeWaveSculpts(ownSculpt, composedSectionSculpt);
        const effBuf =
          clipSculpt && !isIdentityWaveSculpt(clipSculpt)
            ? applyWaveSculptToAudioBuffer(rawBuf, clipSculpt)
            : rawBuf;
        for (const seg of masterSegs) {
          sumClipBuffer(effBuf, seg.startTime, seg.offset, seg.duration, gainL, gainR, true);
        }
      } else {
        const masterSculpt = getTrackOwnSculpt(masterTrackForRef);
        for (const clip of track.clips) {
          const rawBuf = buffers.get(clip.url);
          if (!rawBuf) continue;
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
          const effBuf =
            clipSculpt && !isIdentityWaveSculpt(clipSculpt)
              ? applyWaveSculptToAudioBuffer(rawBuf, clipSculpt)
              : rawBuf;
          sumClipBuffer(effBuf, clip.startTime, clip.offset, clip.duration, gainL, gainR, track.id === 'master');
        }
      }
    }

    // Flush denormals and downcast 64-bit summing bus to f32 output
    const outL = new Float32Array(outFrames);
    const outR = new Float32Array(outFrames);
    let hasAudible = false;
    for (let i = 0; i < outFrames; i++) {
      const l = Math.abs(mixL[i]) < 1e-24 ? 0 : mixL[i];
      const r = Math.abs(mixR[i]) < 1e-24 ? 0 : mixR[i];
      outL[i] = commit ? l : Math.max(-1, Math.min(1, l));
      outR[i] = commit ? r : Math.max(-1, Math.min(1, r));
      if (outL[i] !== 0 || outR[i] !== 0) hasAudible = true;
    }

    if (!hasAudible) {
      throw new Error('Selected reference lanes contain no audible sound');
    }
    return this.encodeWavBlob([outL, outR], sampleRate, outFrames, commit);
  }
}
