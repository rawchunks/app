import type { BipolarPeaks } from '../../audio/peaks';
import { BEAT_STEPS } from '../notes';
import { secondsPerBar, secondsPerBeat } from '../snap';
import type { DAWTrack } from '../types';
import { parseStrudelPattern } from './parse';

const PEAKS_CACHE_LIMIT = 64;
const strudelPeaksCache = new Map<string, BipolarPeaks>();
const trackLayerPeaksCache = new Map<string, number[]>();

/**
 * Synthesizes real bipolar waveform peaks directly from a parsed Strudel pattern
 * so live-coding tracks display an accurate acoustic envelope.
 */
export function synthesizeStrudelBipolarPeaks(
  code: string,
  bins = 512,
  bpm = 120,
  timeSignature: [number, number] = [4, 4],
): BipolarPeaks {
  const count = Math.max(16, Math.floor(bins));
  const safeBpm = Math.max(30, bpm || 120);
  const sigNum = Math.max(1, Math.round(timeSignature[0] || 4));
  const sigDen = Math.max(1, Math.round(timeSignature[1] || 4));
  const cacheKey = `${count}:${safeBpm}:${sigNum}/${sigDen}:${code || ''}`;
  const cached = strudelPeaksCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const mins = new Float32Array(count);
  const maxs = new Float32Array(count);
  const rms = new Float32Array(count);
  const low = new Float32Array(count);
  const mid = new Float32Array(count);
  const high = new Float32Array(count);

  const parsed = parseStrudelPattern(code);
  const rate = Math.max(0.125, parsed.effectiveBarRate || 1.0);
  const patternCycles = parsed.cycles.length > 0 ? parsed.cycles : [parsed.events];
  const hasAnyEvents = patternCycles.some((cyc) => cyc.length > 0);
  const duration = secondsPerBar(safeBpm, [sigNum, sigDen]) / rate;
  if (!hasAnyEvents) {
    const emptyResult = { mins, maxs, rms, low, mid, high, bins: count, duration };
    if (strudelPeaksCache.size >= PEAKS_CACHE_LIMIT) {
      const oldestKey = strudelPeaksCache.keys().next().value;
      if (oldestKey !== undefined) strudelPeaksCache.delete(oldestKey);
    }
    strudelPeaksCache.set(cacheKey, emptyResult);
    return emptyResult;
  }

  const cycles = Math.max(patternCycles.length, Math.min(8, Math.round(rate * 2)));
  const freqFactor = Math.max(0.5, Math.min(2.5, safeBpm / 120));

  for (let c = 0; c < cycles; c++) {
    const cycleEvents = patternCycles[c % patternCycles.length];
    for (const ev of cycleEvents) {
      const startNorm = (c + ev.time) / cycles;
      const durNorm = Math.max(1 / count, ev.duration / cycles);
      if (startNorm >= 1) continue;

      const startBin = Math.max(0, Math.floor(startNorm * count));
      const endBin = Math.min(count - 1, Math.ceil((startNorm + durNorm) * count));
      const span = Math.max(1, endBin - startBin + 1);
      const baseGain = Math.min(1.0, Math.max(0.15, ev.gain ?? 0.85));

      const isKick = ev.value.includes('bd') || ev.value.includes('kick');
      const isSnare = ev.value.includes('sd') || ev.value.includes('snare') || ev.value.includes('cp');
      const isHat = ev.value.includes('hh') || ev.value.includes('hat') || ev.value.includes('oh') || ev.value.includes('ride');
      const decayRate = isKick ? 5.5 : isSnare ? 4.5 : isHat ? 9.0 : 2.8;
      const bandLow = isKick ? 0.8 : isSnare ? 0.2 : isHat ? 0.05 : 0.3;
      const bandMid = isKick ? 0.15 : isSnare ? 0.55 : isHat ? 0.2 : 0.5;
      const bandHigh = isKick ? 0.05 : isSnare ? 0.25 : isHat ? 0.75 : 0.2;

      for (let b = startBin; b <= endBin; b++) {
        const localT = (b - startBin) / span;
        const attack = Math.min(1, localT * 14);
        const decay = Math.exp(-decayRate * localT * freqFactor);
        const harmonic = 0.78 + 0.22 * Math.sin((b - startBin) * (ev.type === 'note' ? 1.7 : 2.9));
        const amp = Math.min(1, baseGain * attack * decay * harmonic);
        const asym = isKick ? 1.08 : isSnare ? 0.96 : 1.0;

        const pos = Math.min(1, amp * asym);
        const neg = -Math.min(1, amp * (2 - asym));
        if (pos > maxs[b]) maxs[b] = pos;
        if (neg < mins[b]) mins[b] = neg;
        const energy = Math.min(1, amp * 0.72);
        if (energy > rms[b]) rms[b] = energy;
        low[b] = Math.max(low[b], bandLow);
        mid[b] = Math.max(mid[b], bandMid);
        high[b] = Math.max(high[b], bandHigh);
      }
    }
  }

  const result = { mins, maxs, rms, low, mid, high, bins: count, duration };
  if (strudelPeaksCache.size >= PEAKS_CACHE_LIMIT) {
    const oldestKey = strudelPeaksCache.keys().next().value;
    if (oldestKey !== undefined) strudelPeaksCache.delete(oldestKey);
  }
  strudelPeaksCache.set(cacheKey, result);
  return result;
}

/**
 * Synthesizes normalized magnitude envelope bins for code, piano roll, and drum sequencer tracks.
 */
export function synthesizeTrackLayerPeaks(
  lane: Pick<
    DAWTrack,
    | 'id'
    | 'type'
    | 'instrumentKind'
    | 'activeVersionId'
    | 'strudelCode'
    | 'patternCode'
    | 'pianoRollNotes'
    | 'midiNotes'
    | 'sequencerVoices'
    | 'drumPattern'
  >,
  bins = 256,
  bpm = 120,
  timeSignature: [number, number] = [4, 4],
): number[] {
  const count = Math.max(16, Math.floor(bins));
  const safeBpm = Math.max(30, bpm || 120);
  const sig: [number, number] = [
    Math.max(1, Math.round(timeSignature[0] || 4)),
    Math.max(1, Math.round(timeSignature[1] || 4)),
  ];
  const stepsPerBar = Math.max(
    4,
    Math.round((secondsPerBar(safeBpm, sig) / secondsPerBeat(safeBpm)) * BEAT_STEPS),
  );
  const notes = lane.midiNotes ?? lane.pianoRollNotes;
  const voices = lane.drumPattern ?? lane.sequencerVoices;
  const code = lane.patternCode ?? lane.strudelCode ?? '';
  const cacheKey = `${count}:${safeBpm}:${sig[0]}/${sig[1]}:${lane.id}:${lane.type}:${lane.instrumentKind ?? ''}:${lane.activeVersionId ?? ''}:${code}:${
    notes ? JSON.stringify(notes) : ''
  }:${voices ? JSON.stringify(voices.map((v) => [v.muted, v.steps])) : ''}`;
  const cached = trackLayerPeaksCache.get(cacheKey);
  if (cached) return cached;

  const values = new Array<number>(count).fill(0.14);
  if (lane.type === 'pianoroll' || lane.instrumentKind === 'keys') {
    const activeNotes = notes ?? [];
    if (activeNotes.length > 0) {
      const totalSteps = stepsPerBar * 4;
      for (let bin = 0; bin < count; bin++) {
        const stepPos = ((bin / count) * totalSteps) % stepsPerBar;
        let energy = 0.08;
        for (const n of activeNotes) {
          if (stepPos >= n.startTime && stepPos < n.startTime + Math.max(0.25, n.duration)) {
            energy += (n.velocity ?? 0.8) * 0.28;
          }
        }
        values[bin] = Math.min(0.95, energy);
      }
    }
  } else if (
    lane.type === 'sequencer' ||
    lane.instrumentKind === 'drums' ||
    Boolean(lane.activeVersionId && voices?.length)
  ) {
    const activeVoices = voices ?? [];
    if (activeVoices.length > 0) {
      const totalSteps = stepsPerBar * 4;
      for (let bin = 0; bin < count; bin++) {
        const stepIdx = Math.floor(((bin / count) * totalSteps) % stepsPerBar);
        let energy = 0.08;
        for (const v of activeVoices) {
          if (!v.muted && v.steps?.[stepIdx]) {
            const vel = Math.max(0.2, Math.min(1, v.velocity?.[stepIdx] ?? 0.8));
            energy += vel * 0.22;
          }
        }
        values[bin] = Math.min(0.95, energy);
      }
    }
  } else if (lane.type === 'strudel' || lane.instrumentKind === 'pattern') {
    const synth = synthesizeStrudelBipolarPeaks(code, count, safeBpm, sig);
    for (let bin = 0; bin < count; bin++) {
      values[bin] = Math.max(0.08, synth.maxs[bin]);
    }
  }

  if (trackLayerPeaksCache.size >= PEAKS_CACHE_LIMIT) {
    const oldestKey = trackLayerPeaksCache.keys().next().value;
    if (oldestKey !== undefined) trackLayerPeaksCache.delete(oldestKey);
  }
  trackLayerPeaksCache.set(cacheKey, values);
  return values;
}
