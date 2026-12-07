/**
 * Real Client-Side Neural Audio Inference (`neural.ts`)
 * - Powered by `onnxruntime-web` (WebGPU Execution Provider with WASM SIMD128 fallback, zero COOP/COEP)
 * - Lazy on-demand model download cached in browser `CacheStorage` (0 KB initial bundle bloat)
 * - Polyphonic Audio-to-MIDI using Spotify Basic Pitch ONNX (88-key polyphonic frame + onset + contour CNN)
 * - Zero heuristic DSP stubs masquerading as ML
 */

import { SHARP_NOTES } from '../audio/theory';
import type { PianoRollNote } from './types';

const MODEL_CACHE_NAME = 'rawchunks-neural-models-v1';
const BASIC_PITCH_SAMPLE_RATE = 22050;
const BASIC_PITCH_WINDOW_SAMPLES = 43844; // ~1.988s exact model input window
const BASIC_PITCH_HOP_FRAMES = 142; // 172 total frames - 30 overlap frames
const BASIC_PITCH_FFT_HOP = 256;
const BASIC_PITCH_HOP_SAMPLES = BASIC_PITCH_HOP_FRAMES * BASIC_PITCH_FFT_HOP; // 36352
const MIDI_OFFSET = 21; // A0 (88 piano keys: MIDI 21..108)

// Official Apache-2.0 Spotify Basic Pitch ONNX weights (cached in CacheStorage on first click)
const BASIC_PITCH_MODEL_URLS = [
  '/models/basic-pitch.onnx',
  'https://raw.githubusercontent.com/spotify/basic-pitch/main/basic_pitch/saved_models/icassp_2022/nmp.onnx',
];

type OrtModule = typeof import('onnxruntime-web');
type OrtSession = import('onnxruntime-web').InferenceSession;

let ortPromise: Promise<OrtModule> | null = null;
let basicPitchSessionPromise: Promise<{ session: OrtSession; provider: 'webgpu' | 'wasm' }> | null = null;

async function loadOrt(): Promise<OrtModule> {
  if (!ortPromise) {
    ortPromise = (async () => {
      const hasWebGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
      const ort = hasWebGpu
        ? ((await import('onnxruntime-web/webgpu')) as unknown as OrtModule)
        : await import('onnxruntime-web');
      // Avoid SharedArrayBuffer / COOP-COEP requirement in WASM fallback
      if (ort.env?.wasm) {
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.simd = true;
      }
      return ort;
    })();
  }
  return ortPromise;
}

async function fetchModelBytesWithCache(urls: string[]): Promise<Uint8Array> {
  const cache = typeof caches !== 'undefined' ? await caches.open(MODEL_CACHE_NAME).catch(() => null) : null;

  for (const url of urls) {
    if (cache) {
      const hit = await cache.match(url).catch(() => undefined);
      if (hit && hit.ok) {
        return new Uint8Array(await hit.arrayBuffer());
      }
    }
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('text/html')) continue;
      const clone = res.clone();
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength < 64_000) continue; // Guard against SPA HTML fallback responses
      if (cache) {
        void cache.put(url, clone).catch(() => {});
      }
      return bytes;
    } catch {
      continue;
    }
  }

  throw new Error('Could not load Basic Pitch ONNX model weights');
}

async function getBasicPitchSession(): Promise<{ session: OrtSession; provider: 'webgpu' | 'wasm' }> {
  if (!basicPitchSessionPromise) {
    basicPitchSessionPromise = (async () => {
      const [ort, modelBytes] = await Promise.all([
        loadOrt(),
        fetchModelBytesWithCache(BASIC_PITCH_MODEL_URLS),
      ]);

      const hasWebGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
      if (hasWebGpu) {
        try {
          const session = await ort.InferenceSession.create(modelBytes, {
            executionProviders: ['webgpu', 'wasm'],
          });
          return { session, provider: 'webgpu' as const };
        } catch {
          // Fall through to WASM SIMD128 provider
        }
      }

      const session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: ['wasm'],
      });
      return { session, provider: 'wasm' as const };
    })().catch((err) => {
      basicPitchSessionPromise = null;
      throw err;
    });
  }
  return basicPitchSessionPromise;
}

async function resampleToMono22050(audioBuffer: AudioBuffer): Promise<Float32Array> {
  const srcRate = audioBuffer.sampleRate;
  const frames = audioBuffer.length;
  const channels = audioBuffer.numberOfChannels;

  if (typeof OfflineAudioContext !== 'undefined' && srcRate !== BASIC_PITCH_SAMPLE_RATE) {
    const outLen = Math.max(1, Math.round((frames * BASIC_PITCH_SAMPLE_RATE) / srcRate));
    const offline = new OfflineAudioContext(1, outLen, BASIC_PITCH_SAMPLE_RATE);
    const src = offline.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  }

  // Mono downmix + linear resample fallback
  const mono = new Float32Array(frames);
  for (let c = 0; c < channels; c++) {
    const ch = audioBuffer.getChannelData(c);
    const inv = 1 / channels;
    for (let i = 0; i < frames; i++) mono[i] += ch[i] * inv;
  }
  if (srcRate === BASIC_PITCH_SAMPLE_RATE) return mono;

  const ratio = srcRate / BASIC_PITCH_SAMPLE_RATE;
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

function midiToPitchName(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  return `${SHARP_NOTES[pc]}${oct}`;
}

/**
 * Polyphonic hysteresis note decoder over Basic Pitch 88-key frame & onset posteriors.
 * Supports simultaneous chords across all 88 piano keys (MIDI 21..108).
 */
export function decodePolyphonicPosteriors(
  frameProbs: Float32Array,
  onsetProbs: Float32Array,
  numFrames: number,
  bpm: number,
  opts?: { onsetThreshold?: number; frameThreshold?: number; minNoteFrames?: number },
): PianoRollNote[] {
  const onsetThresh = opts?.onsetThreshold ?? 0.5;
  const frameThresh = opts?.frameThreshold ?? 0.3;
  const minNoteFrames = opts?.minNoteFrames ?? 5;
  const secPerFrame = BASIC_PITCH_FFT_HOP / BASIC_PITCH_SAMPLE_RATE;
  const stepsPerSec = (bpm / 60) * 4;
  const notes: PianoRollNote[] = [];

  for (let pitchIdx = 0; pitchIdx < 88; pitchIdx++) {
    const midi = MIDI_OFFSET + pitchIdx;
    let activeStart = -1;
    let peakConf = 0;
    let gapFrames = 0;

    const flush = (endFrame: number) => {
      if (activeStart < 0) return;
      const lenFrames = endFrame - activeStart;
      if (lenFrames >= minNoteFrames) {
        const startSec = activeStart * secPerFrame;
        const durSec = lenFrames * secPerFrame;
        notes.push({
          id: `bp-${midi}-${notes.length + 1}`,
          midi,
          pitch: midiToPitchName(midi),
          startTime: Number((startSec * stepsPerSec).toFixed(3)),
          duration: Number(Math.max(0.25, durSec * stepsPerSec).toFixed(3)),
          velocity: Number(Math.max(0.25, Math.min(1, peakConf)).toFixed(2)),
        });
      }
      activeStart = -1;
      peakConf = 0;
      gapFrames = 0;
    };

    for (let f = 0; f < numFrames; f++) {
      const idx = f * 88 + pitchIdx;
      const fp = frameProbs[idx] ?? 0;
      const op = onsetProbs[idx] ?? 0;
      const prevOp = f > 0 ? (onsetProbs[(f - 1) * 88 + pitchIdx] ?? 0) : 0;
      const nextOp = f + 1 < numFrames ? (onsetProbs[(f + 1) * 88 + pitchIdx] ?? 0) : 0;
      const isOnsetPeak = op >= onsetThresh && op >= prevOp && op >= nextOp;

      if (isOnsetPeak) {
        if (activeStart >= 0) flush(f);
        activeStart = f;
        peakConf = Math.max(fp, op);
        gapFrames = 0;
      } else if (activeStart >= 0) {
        if (fp >= frameThresh) {
          peakConf = Math.max(peakConf, fp);
          gapFrames = 0;
        } else {
          gapFrames++;
          if (gapFrames > 2) {
            flush(f - gapFrames + 1);
          }
        }
      } else if (fp >= Math.max(frameThresh + 0.18, 0.52)) {
        activeStart = f;
        peakConf = fp;
        gapFrames = 0;
      }
    }
    flush(numFrames);
  }

  notes.sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
  return notes;
}

/**
 * Runs genuine polyphonic neural Audio-to-MIDI inference locally in the browser using
 * `onnxruntime-web` (WebGPU / WASM SIMD128) + Spotify Basic Pitch ONNX weights.
 */
export async function transcribePolyphonicOnnx(
  audioBuffer: AudioBuffer,
  bpm = 120,
  maxSeconds = 16,
): Promise<{ notes: PianoRollNote[]; provider: 'webgpu' | 'wasm' }> {
  const [ort, { session, provider }, mono] = await Promise.all([
    loadOrt(),
    getBasicPitchSession(),
    resampleToMono22050(audioBuffer),
  ]);

  const maxSamples = Math.min(mono.length, Math.round(maxSeconds * BASIC_PITCH_SAMPLE_RATE));
  const halfOverlap = Math.floor((BASIC_PITCH_WINDOW_SAMPLES - BASIC_PITCH_HOP_SAMPLES) / 2);
  const inputName = session.inputNames[0];

  const frameChunks: Float32Array[] = [];
  const onsetChunks: Float32Array[] = [];
  let totalFrames = 0;

  for (let start = 0; start < maxSamples; start += BASIC_PITCH_HOP_SAMPLES) {
    const windowData = new Float32Array(BASIC_PITCH_WINDOW_SAMPLES);
    for (let i = 0; i < BASIC_PITCH_WINDOW_SAMPLES; i++) {
      const srcIdx = start - halfOverlap + i;
      if (srcIdx >= 0 && srcIdx < maxSamples) {
        windowData[i] = mono[srcIdx];
      }
    }

    const tensor = new ort.Tensor('float32', windowData, [1, BASIC_PITCH_WINDOW_SAMPLES, 1]);
    const outputs = await session.run({ [inputName]: tensor });

    // Locate the 88-key frame & onset tensors by shape ([1, T, 88])
    const mat88: Array<{ name: string; data: Float32Array; frames: number }> = [];
    for (const [name, out] of Object.entries(outputs)) {
      if (out.dims.length === 3 && out.dims[2] === 88) {
        mat88.push({
          name: name.toLowerCase(),
          data: out.data as Float32Array,
          frames: Number(out.dims[1]),
        });
      }
    }
    if (mat88.length < 2) {
      throw new Error('Unexpected Basic Pitch ONNX output tensor layout');
    }

    const onsetTensor =
      mat88.find((m) => m.name.includes('onset') || m.name.includes('2')) ?? mat88[1];
    const frameTensor =
      mat88.find((m) => m !== onsetTensor && (m.name.includes('note') || m.name.includes('1'))) ??
      mat88.find((m) => m !== onsetTensor) ??
      mat88[0];

    const trimStart = Math.min(15, Math.floor(frameTensor.frames / 6));
    const keepFrames = Math.min(BASIC_PITCH_HOP_FRAMES, Math.max(1, frameTensor.frames - trimStart * 2));
    frameChunks.push(frameTensor.data.subarray(trimStart * 88, (trimStart + keepFrames) * 88));
    onsetChunks.push(onsetTensor.data.subarray(trimStart * 88, (trimStart + keepFrames) * 88));
    totalFrames += keepFrames;
  }

  const allFrames = new Float32Array(totalFrames * 88);
  const allOnsets = new Float32Array(totalFrames * 88);
  let cursor = 0;
  for (let i = 0; i < frameChunks.length; i++) {
    allFrames.set(frameChunks[i], cursor);
    allOnsets.set(onsetChunks[i], cursor);
    cursor += frameChunks[i].length;
  }

  const notes = decodePolyphonicPosteriors(allFrames, allOnsets, totalFrames, bpm);
  return { notes, provider };
}
