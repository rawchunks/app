/**
 * Client-Side Audio Analysis & Audio-to-MIDI Inference (`neural.ts`)
 * - Delegates polyphonic transcription (`worker/mir.ts`) and pure-DSP MIR off the main thread
 * - Local Tempo/Beats (STFT flux + lag-weighted autocorrelation + DP grid), Key/Chords (chroma + K-S),
 *   Melody F0 (CMNDF/YIN + harmonic comb), and 24-dim log-Mel MFCC + Chroma + Spectral embeddings
 */

import type { PianoRollNote } from './types';
import {
  ACOUSTIC_EMBEDDING_DIM,
  BASIC_PITCH_SAMPLE_RATE,
  MIR_ANALYSIS_SAMPLE_RATE,
  MIR_MODEL_URLS,
  MODEL_CDN,
  decodePolyphonicPosteriors,
  extractAcousticEmbeddingPcm,
  type DetectedChord,
  type KeyChordsResult,
  type MelodyF0Result,
  type MelodyFrame,
  type MirExecutionProvider,
  type MirWorkerResponse,
  type TempoBeatResult,
} from './worker/mir';
import { callMirWorker } from './worker/pool';

export {
  ACOUSTIC_EMBEDDING_DIM,
  BASIC_PITCH_SAMPLE_RATE,
  MIR_ANALYSIS_SAMPLE_RATE,
  MIR_MODEL_URLS,
  MODEL_CDN,
  decodePolyphonicPosteriors,
  type DetectedChord,
  type KeyChordsResult,
  type MelodyF0Result,
  type MelodyFrame,
  type MirExecutionProvider,
  type TempoBeatResult,
};

function downmixBufferToMono(audioBuffer: AudioBuffer): { mono: Float32Array; sampleRate: number } {
  const frames = audioBuffer.length;
  const channels = Math.max(1, audioBuffer.numberOfChannels);
  const sampleRate = Math.max(8000, audioBuffer.sampleRate || 48000);
  const mono = new Float32Array(frames);
  const inv = 1 / channels;
  for (let c = 0; c < channels; c++) {
    const ch = audioBuffer.getChannelData(c);
    for (let i = 0; i < frames; i++) mono[i] += ch[i] * inv;
  }
  return { mono, sampleRate };
}

async function resampleToMono(audioBuffer: AudioBuffer, targetRate: number): Promise<Float32Array> {
  const srcRate = audioBuffer.sampleRate || 48000;
  const frames = audioBuffer.length;
  const channels = Math.max(1, audioBuffer.numberOfChannels);

  if (typeof OfflineAudioContext !== 'undefined' && srcRate !== targetRate && frames > 0) {
    const outLen = Math.max(1, Math.round((frames * targetRate) / srcRate));
    const offline = new OfflineAudioContext(1, outLen, targetRate);
    const src = offline.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0).slice();
  }

  const mono = new Float32Array(frames);
  const inv = 1 / channels;
  for (let c = 0; c < channels; c++) {
    const ch = audioBuffer.getChannelData(c);
    for (let i = 0; i < frames; i++) mono[i] += ch[i] * inv;
  }
  if (srcRate === targetRate) return mono;

  const ratio = srcRate / targetRate;
  const outLen = Math.max(1, Math.floor(frames / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(frames - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = mono[i0] + (mono[i1] - mono[i0]) * frac;
  }
  return out;
}

/**
 * Full-track polyphonic neural Audio-to-MIDI transcription off the main thread
 * using overlapping ~2.0 s windows (zero duration cap, zero tensor leaks).
 */
export async function transcribePolyphonicOnnx(
  audioBuffer: AudioBuffer,
  bpm = 120,
  optsOrIgnoredCap?: number | { onsetThreshold?: number; frameThreshold?: number; minNoteFrames?: number },
): Promise<{ notes: PianoRollNote[]; provider: MirExecutionProvider; windowsProcessed: number }> {
  const opts = typeof optsOrIgnoredCap === 'object' && optsOrIgnoredCap !== null ? optsOrIgnoredCap : undefined;
  const mono = await resampleToMono(audioBuffer, BASIC_PITCH_SAMPLE_RATE);

  const res = await callMirWorker<
    Extract<MirWorkerResponse, { ok: true; kind: 'runBasicPitch' }>
  >(
    {
      kind: 'runBasicPitch',
      mono22050: mono,
      bpm,
      onsetThreshold: opts?.onsetThreshold,
      frameThreshold: opts?.frameThreshold,
      minNoteFrames: opts?.minNoteFrames,
    },
    [mono.buffer],
  );
  return {
    notes: res.notes,
    provider: res.provider,
    windowsProcessed: res.windowsProcessed,
  };
}

/**
 * Detects local tempo (60–200 BPM), confidence, and DP-aligned beat grid off the main thread.
 */
export async function detectTempoAndBeats(audioBuffer: AudioBuffer): Promise<TempoBeatResult> {
  const { mono, sampleRate } = downmixBufferToMono(audioBuffer);
  const res = await callMirWorker<
    Extract<MirWorkerResponse, { ok: true; kind: 'detectTempoAndBeats' }>
  >({ kind: 'detectTempoAndBeats', mono, sampleRate }, [mono.buffer]);
  return res.result;
}

/**
 * Detects musical key (Krumhansl-Schmuckler) and beat-synchronous triad/7th chords off the main thread.
 */
export async function detectKeyAndChords(
  audioBuffer: AudioBuffer,
  beatsSec?: readonly number[],
): Promise<KeyChordsResult> {
  const { mono, sampleRate } = downmixBufferToMono(audioBuffer);
  const res = await callMirWorker<
    Extract<MirWorkerResponse, { ok: true; kind: 'detectKeyAndChords' }>
  >(
    {
      kind: 'detectKeyAndChords',
      mono,
      sampleRate,
      ...(beatsSec && beatsSec.length > 0 ? { beatsSec: [...beatsSec] } : {}),
    },
    [mono.buffer],
  );
  return res.result;
}

/**
 * Extracts monophonic F0 pitch contour (65–1046 Hz) via YIN CMNDF + harmonic-comb off the main thread.
 */
export async function extractMelodyF0(audioBuffer: AudioBuffer): Promise<MelodyF0Result> {
  const { mono, sampleRate } = downmixBufferToMono(audioBuffer);
  const res = await callMirWorker<
    Extract<MirWorkerResponse, { ok: true; kind: 'extractMelodyF0' }>
  >({ kind: 'extractMelodyF0', mono, sampleRate }, [mono.buffer]);
  return res.result;
}

/**
 * Computes a 24-dim L2-normalized log-Mel MFCC + 12-bin Chroma + Spectral shape embedding off the main thread.
 */
export async function extractAcousticEmbedding(audioBuffer: AudioBuffer): Promise<number[]> {
  const { mono, sampleRate } = downmixBufferToMono(audioBuffer);
  const res = await callMirWorker<
    Extract<MirWorkerResponse, { ok: true; kind: 'extractAcousticEmbedding' }>
  >({ kind: 'extractAcousticEmbedding', mono, sampleRate }, [mono.buffer]);
  return res.embedding;
}

/**
 * Synchronous 24-dim acoustic embedding helper sharing the identical STFT MFCC+Chroma+Spectral DSP core.
 */
export function extractAcousticEmbeddingSync(audioBuffer: AudioBuffer): number[] {
  const { mono, sampleRate } = downmixBufferToMono(audioBuffer);
  return extractAcousticEmbeddingPcm(mono, sampleRate);
}
