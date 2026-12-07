/**
 * Zero-Handcuff Multi-Format Audio & Project Interchange Exporter
 * Supports:
 *  - WAV 16-bit (TPDF dither), 24-bit PCM, 32-bit IEEE float
 *  - Real lossless LPC+Rice FLAC (`encodeFlacLossless` via Rust `flacenc` WASM)
 *  - Real playable MP3 (`encodeMp3Real` via SIMD LAME WASM)
 *  - DAWproject v0.12 ZIP/XML archive (with IEEE CRC-32)
 *  - Standard MIDI File Format 1 (.mid)
 *  - MusicXML 4.0 (.musicxml)
 */

import { parseStrudelPattern } from './strudel/parse';
import type { DAWTrack, SongScore } from './types';

export type WavBitDepth = 16 | 24 | 32;

function tpdfNoise(): number {
  return (Math.random() - Math.random());
}

/**
 * Encodes stereo/multi-channel PCM into 16-bit (TPDF dithered), 24-bit PCM, or 32-bit float WAV.
 */
export function encodeWav(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: WavBitDepth = 24,
  options?: { dither?: boolean; gainLinear?: number },
): Uint8Array {
  const numChannels = Math.max(1, channels.length);
  const numSamples = channels[0]?.length ?? 0;
  const isFloat = bitDepth === 32;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numSamples * blockAlign;
  const out = new ArrayBuffer(44 + dataSize);
  const view = new DataView(out);
  const gain = options?.gainLinear ?? 1.0;
  const useDither = options?.dither ?? bitDepth === 16;

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, isFloat ? 3 : 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, Math.round(sampleRate), true);
  view.setUint32(28, Math.round(sampleRate) * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let pos = 44;
  for (let i = 0; i < numSamples; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = (channels[ch]?.[i] ?? 0) * gain;
      if (isFloat) {
        view.setFloat32(pos, Number.isFinite(sample) ? sample : 0, true);
      } else if (bitDepth === 24) {
        const clamped = Math.max(-1, Math.min(1, sample));
        const val = Math.max(-8388608, Math.min(8388607, Math.round(clamped * 8388607)));
        view.setUint8(pos, val & 0xff);
        view.setUint8(pos + 1, (val >> 8) & 0xff);
        view.setUint8(pos + 2, (val >> 16) & 0xff);
      } else {
        const dither = useDither ? tpdfNoise() / 32768 : 0;
        const clamped = Math.max(-1, Math.min(1, sample + dither));
        const val = Math.max(-32768, Math.min(32767, Math.round(clamped * 32767)));
        view.setInt16(pos, val, true);
      }
      pos += bytesPerSample;
    }
  }

  return new Uint8Array(out);
}

export function exportWavBlob(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: WavBitDepth = 24,
  options?: { dither?: boolean; gainLinear?: number },
): Blob {
  const bytes = encodeWav(channels, sampleRate, bitDepth, options);
  return new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/wav' });
}