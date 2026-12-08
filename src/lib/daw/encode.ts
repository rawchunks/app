/**
 * Production Off-Main-Thread Audio Encoding (`encode.ts`)
 * - Pure-Rust Lossless FLAC (`flacenc` Apache-2.0) & Clean-Room MP3 (`audio2mp3-core` MIT/Apache-2.0)
 * - Browser-native WebCodecs Opus/AAC via `mediabunny` (`AudioSample` f32-planar, zero `AudioBuffer`)
 * - Delegated transparently to static Vite `?worker` (`worker/bounce.ts`) with zero GPL/LGPL deps
 */

import { callBounceWorker } from './worker/pool';
import type { BounceWorkerResponse, WebCodecsAudioFormat } from './worker/bounce';

export type { WebCodecsAudioFormat };
export type DitherShape = 'none' | 'tpdf' | 'shaped';

/**
 * Encodes stereo PCM into 16-bit, 24-bit, or 32-bit float WAV via Rust WASM `engine.wasm`
 * inside `worker/bounce.ts`, with true `none` / `tpdf` / F-weighted `shaped` noise shaping.
 */
export async function encodeWavOffThread(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: 16 | 24 | 32 = 24,
  ditherShape: DitherShape = bitDepth === 32 ? 'none' : 'tpdf',
): Promise<Uint8Array> {
  const srcL = channels[0] ?? new Float32Array(0);
  const srcR = channels[1] ?? srcL;
  const frames = Math.min(srcL.length, srcR.length);
  if (frames === 0) {
    throw new Error('Cannot encode empty audio buffer to WAV');
  }
  const left = srcL.slice(0, frames);
  const right = srcR.slice(0, frames);
  const res = await callBounceWorker<Extract<BounceWorkerResponse, { ok: true; kind: 'encodeWav' }>>(
    {
      kind: 'encodeWav',
      left,
      right,
      sampleRate: Math.max(8000, Math.round(sampleRate) || 48000),
      bitDepth,
      ditherShape: bitDepth === 32 ? 'none' : ditherShape,
    },
    [left.buffer, right.buffer],
  );
  return res.bytes;
}

export async function encodeWavBlobOffThread(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: 16 | 24 | 32 = 24,
  ditherShape: DitherShape = bitDepth === 32 ? 'none' : 'tpdf',
): Promise<Blob> {
  const bytes = await encodeWavOffThread(channels, sampleRate, bitDepth, ditherShape);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return new Blob([ab], { type: 'audio/wav' });
}

export interface FlacEncodeResult {
  blob: Blob;
  bytes: Uint8Array;
  rawPcmBytes: number;
  compressionRatio: number;
}

/**
 * Feature-detects browser-native WebCodecs `AudioEncoder` support for Opus or AAC-LC
 * so unsupported codecs (e.g., AAC on Firefox Linux) are dynamically gated rather than failing silently.
 */
export async function isWebCodecsAudioSupported(
  codec: WebCodecsAudioFormat,
  sampleRate = 48000,
  bitrate = codec === 'opus' ? 192_000 : 256_000,
): Promise<boolean> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioEncoder.isConfigSupported !== 'function') {
    return false;
  }
  try {
    const res = await AudioEncoder.isConfigSupported({
      codec: codec === 'opus' ? 'opus' : 'mp4a.40.2',
      sampleRate: Math.round(sampleRate) || 48000,
      numberOfChannels: 2,
      bitrate,
    });
    return Boolean(res.supported);
  } catch {
    return false;
  }
}

/**
 * Encodes stereo PCM via pure-Rust `flacenc` (Apache-2.0) inside `worker/bounce.ts`.
 */
export async function encodeFlacLossless(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: 16 | 24 = 24,
): Promise<FlacEncodeResult> {
  const srcL = channels[0] ?? new Float32Array(0);
  const srcR = channels[1] ?? srcL;
  const frames = Math.min(srcL.length, srcR.length);
  if (frames === 0) {
    throw new Error('Cannot encode empty audio buffer to FLAC');
  }
  const left = srcL.slice(0, frames);
  const right = srcR.slice(0, frames);
  const res = await callBounceWorker<Extract<BounceWorkerResponse, { ok: true; kind: 'encodeFlac' }>>(
    {
      kind: 'encodeFlac',
      left,
      right,
      sampleRate: Math.round(sampleRate) || 48000,
      bitDepth,
    },
    [left.buffer, right.buffer],
  );
  const ab = res.bytes.buffer.slice(res.bytes.byteOffset, res.bytes.byteOffset + res.bytes.byteLength) as ArrayBuffer;
  return {
    blob: new Blob([ab], { type: 'audio/flac' }),
    bytes: res.bytes,
    rawPcmBytes: res.rawPcmBytes,
    compressionRatio: res.compressionRatio,
  };
}

/**
 * Encodes stereo PCM into clean-room MPEG-1 Layer III (.mp3) with Xing Info header
 * via pure-Rust `audio2mp3-core` inside `worker/bounce.ts` (zero LGPL / LAME).
 */
export async function encodeMp3Real(
  channels: Float32Array[],
  sampleRate: number,
  kbps: 192 | 256 | 320 = 320,
): Promise<Blob> {
  const srcL = channels[0] ?? new Float32Array(0);
  const srcR = channels[1] ?? srcL;
  const frames = Math.min(srcL.length, srcR.length);
  if (frames === 0) {
    throw new Error('Cannot encode empty audio buffer to MP3');
  }
  const left = srcL.slice(0, frames);
  const right = srcR.slice(0, frames);
  const res = await callBounceWorker<Extract<BounceWorkerResponse, { ok: true; kind: 'encodeMp3' }>>(
    {
      kind: 'encodeMp3',
      left,
      right,
      sampleRate: Math.round(sampleRate) || 48000,
      kbps,
    },
    [left.buffer, right.buffer],
  );
  const ab = res.bytes.buffer.slice(res.bytes.byteOffset, res.bytes.byteOffset + res.bytes.byteLength) as ArrayBuffer;
  return new Blob([ab], { type: 'audio/mpeg' });
}

/**
 * Encodes stereo PCM into Opus (.webm) or AAC-LC (.m4a) off the main thread via WebCodecs + `mediabunny`.
 */
export async function encodeWebCodecsAudio(
  channels: Float32Array[],
  sampleRate: number,
  codec: WebCodecsAudioFormat,
  bitrate = codec === 'opus' ? 192_000 : 256_000,
): Promise<Blob> {
  const srcL = channels[0] ?? new Float32Array(0);
  const srcR = channels[1] ?? srcL;
  const frames = Math.min(srcL.length, srcR.length);
  if (frames === 0) {
    throw new Error(`Cannot encode empty audio buffer to ${codec.toUpperCase()}`);
  }
  const left = srcL.slice(0, frames);
  const right = srcR.slice(0, frames);
  const res = await callBounceWorker<Extract<BounceWorkerResponse, { ok: true; kind: 'encodeWebCodecs' }>>(
    {
      kind: 'encodeWebCodecs',
      left,
      right,
      sampleRate: Math.round(sampleRate) || 48000,
      codec,
      bitrate,
    },
    [left.buffer, right.buffer],
  );
  const ab = res.bytes.buffer.slice(res.bytes.byteOffset, res.bytes.byteOffset + res.bytes.byteLength) as ArrayBuffer;
  return new Blob([ab], { type: res.mimeType });
}
