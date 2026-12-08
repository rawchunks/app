import { dspHost } from '../daw/host';

export interface ParsedWav {
  format: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataSize: number;
  totalFrames: number;
  readSample: (frame: number, channel?: number) => number;
}

const RIFF_MAGIC = 0x52494646;
const WAVE_MAGIC = 0x57415645;
const FMT_CHUNK = 0x666d7420;
const DATA_CHUNK = 0x64617461;

/**
 * Parses a RIFF/WAVE header and returns a zero-copy sample reader.
 * Pass `strict: true` for full-file decoding validation (throws on truncated/malformed chunks);
 * pass `strict: false` for ranged prefix scans (clamps available frames to received bytes).
 */
export function parseWav(
  buffer: ArrayBuffer,
  options: { strict?: boolean } = {},
): ParsedWav | null {
  const { strict = true } = options;
  const view = new DataView(buffer);
  if (
    view.byteLength < 12 ||
    view.getUint32(0, false) !== RIFF_MAGIC ||
    view.getUint32(8, false) !== WAVE_MAGIC
  ) {
    return null;
  }

  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let blockAlign = 0;
  let dataOffset = -1;
  let dataSize = 0;

  for (let cursor = 12; cursor + 8 <= view.byteLength; ) {
    const id = view.getUint32(cursor, false);
    const size = view.getUint32(cursor + 4, true);
    const body = cursor + 8;

    if (strict && body + size > view.byteLength) {
      throw new Error('Truncated WAV chunk');
    }

    if (id === FMT_CHUNK) {
      if (size < 16 || body + 16 > view.byteLength) {
        if (strict) throw new Error('Invalid WAV format');
        return null;
      }
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      blockAlign = view.getUint16(body + 12, true);
      bitsPerSample = view.getUint16(body + 14, true);
      if (format === 0xfffe && size >= 40 && body + 26 <= view.byteLength) {
        format = view.getUint16(body + 24, true);
      }
    } else if (id === DATA_CHUNK) {
      dataOffset = body;
      dataSize = size;
      if (!strict) break;
    }

    cursor = body + size + (size % 2);
  }

  if (dataOffset < 0 || dataOffset >= view.byteLength || !channels || !sampleRate || !bitsPerSample) {
    if (strict) throw new Error('Invalid WAV layout');
    return null;
  }

  const bytesPerSample = bitsPerSample / 8;
  const expectedAlign = channels * bytesPerSample;
  if (strict && (blockAlign !== expectedAlign || dataSize % blockAlign !== 0)) {
    throw new Error('Invalid WAV layout');
  }

  const frameSize = strict ? blockAlign : Math.max(1, Math.floor(expectedAlign));
  const supported =
    (format === 1 && [8, 16, 24, 32].includes(bitsPerSample)) ||
    (format === 3 && [32, 64].includes(bitsPerSample));
  if (!supported) return null;

  const availableBytes = strict
    ? dataSize
    : Math.min(view.byteLength - dataOffset, dataSize || view.byteLength - dataOffset);
  const totalFrames = Math.floor(availableBytes / frameSize);

  const readSample = (frame: number, channel = 0): number => {
    const position = dataOffset + frame * frameSize + channel * bytesPerSample;
    if (position + bytesPerSample > view.byteLength) return 0;
    if (format === 3) {
      return bitsPerSample === 32
        ? view.getFloat32(position, true)
        : view.getFloat64(position, true);
    }
    if (bitsPerSample === 8) return (view.getUint8(position) - 128) / 128;
    if (bitsPerSample === 16) return view.getInt16(position, true) / 32768;
    if (bitsPerSample === 24) {
      return (
        ((view.getInt8(position + 2) << 16) |
          (view.getUint8(position + 1) << 8) |
          view.getUint8(position)) /
        8388608
      );
    }
    return view.getInt32(position, true) / 2147483648;
  };

  return {
    format,
    channels,
    sampleRate,
    bitsPerSample,
    blockAlign: frameSize,
    dataOffset,
    dataSize: availableBytes,
    totalFrames,
    readSample,
  };
}

export type WavBitDepth = 16 | 24 | 32;

function tpdfNoise(): number {
  return Math.random() - Math.random();
}

/**
 * Single shared RIFF/WAVE encoder for the entire app:
 * supports 16-bit PCM (with optional TPDF dither), 24-bit PCM, and 32-bit IEEE float.
 */
export function encodeWav(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: WavBitDepth = 24,
  options?: { dither?: boolean; gainLinear?: number; numSamples?: number },
): Uint8Array {
  const numChannels = Math.max(1, channels.length);
  const numSamples =
    options?.numSamples !== undefined ? Math.max(0, options.numSamples) : (channels[0]?.length ?? 0);
  const isFloat = bitDepth === 32;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const sr = Math.round(sampleRate) || 48000;
  const dataSize = numSamples * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const gain = options?.gainLinear ?? 1.0;
  const useDither = options?.dither ?? bitDepth === 16;

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, isFloat ? 3 : 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = (channels[c]?.[i] ?? 0) * gain;
      if (isFloat) {
        view.setFloat32(offset, Number.isFinite(sample) ? sample : 0, true);
      } else if (bitDepth === 24) {
        const clamped = Math.max(-1, Math.min(1, Number.isFinite(sample) ? sample : 0));
        const val = Math.max(-8388608, Math.min(8388607, Math.round(clamped * 8388607)));
        view.setUint8(offset, val & 0xff);
        view.setUint8(offset + 1, (val >> 8) & 0xff);
        view.setUint8(offset + 2, (val >> 16) & 0xff);
      } else {
        const dither = useDither ? tpdfNoise() / 32768 : 0;
        const clamped = Math.max(-1, Math.min(1, (Number.isFinite(sample) ? sample : 0) + dither));
        const val = Math.max(-32768, Math.min(32767, Math.round(clamped * 32767)));
        view.setInt16(offset, val, true);
      }
      offset += bytesPerSample;
    }
  }

  return new Uint8Array(buffer);
}

export function encodeWavBuffer(
  channels: Float32Array[],
  sampleRate: number,
  numSamples: number,
  floating = false,
): ArrayBuffer {
  const bytes = encodeWav(channels, sampleRate, floating ? 32 : 16, {
    dither: false,
    numSamples,
  });
  return bytes.buffer as ArrayBuffer;
}

export function encodeWavBlob(
  channels: Float32Array[],
  sampleRate: number,
  numSamples: number,
  floating = false,
): Blob {
  return new Blob([encodeWavBuffer(channels, sampleRate, numSamples, floating)], {
    type: 'audio/wav',
  });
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

export function wavBufferToDataUrl(wavBuffer: ArrayBuffer): string {
  const bytes = new Uint8Array(wavBuffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:audio/wav;base64,${btoa(binary)}`;
}

export function resampleMono(
  chunks: Float32Array[],
  sourceRate: number,
  targetRate = 16000,
): Float32Array {
  const totalLength = chunks.reduce((acc, c) => acc + c.length, 0);
  if (totalLength === 0) return new Float32Array(0);
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  const ratio = sourceRate / targetRate;
  const outLength = Math.max(1, Math.round(totalLength / ratio));
  const resampled = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIdx = i * ratio;
    const idx0 = Math.floor(srcIdx);
    const idx1 = Math.min(totalLength - 1, idx0 + 1);
    const frac = srcIdx - idx0;
    resampled[i] = merged[idx0] * (1 - frac) + merged[idx1] * frac;
  }
  return resampled;
}

export function encodeWavDataUrl(
  channels: Float32Array[],
  sampleRate: number,
  numSamples: number,
  floating = false,
): string {
  return wavBufferToDataUrl(encodeWavBuffer(channels, sampleRate, numSamples, floating));
}

let sharedDecodeContext: BaseAudioContext | null = null;
let sharedDecodeSampleRate = 0;

export function getDecodeContext(): BaseAudioContext {
  if (typeof window === 'undefined') {
    throw new Error('Web Audio not available in SSR');
  }
  const targetSampleRate = dspHost.sampleRate || 48000;
  if (sharedDecodeContext && sharedDecodeSampleRate === targetSampleRate) {
    return sharedDecodeContext;
  }
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;
  if (OfflineCtx) {
    sharedDecodeContext = new OfflineCtx(1, 1, targetSampleRate);
    sharedDecodeSampleRate = targetSampleRate;
    return sharedDecodeContext;
  }
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('Web Audio API not supported in this environment');
  }
  sharedDecodeContext = new AudioCtx();
  sharedDecodeSampleRate = sharedDecodeContext.sampleRate || targetSampleRate;
  return sharedDecodeContext;
}

/**
 * Decodes audio data from an ArrayBuffer using a singleton OfflineAudioContext so it never
 * leaks hardware audio contexts or triggers browser autoplay warnings.
 */
export async function decodeAudioBuffer(arrayBuffer: ArrayBuffer): Promise<AudioBuffer> {
  await Promise.resolve();
  const decodeCtx = getDecodeContext();
  const copy = arrayBuffer.slice(0);
  return new Promise<AudioBuffer>((resolve, reject) => {
    decodeCtx.decodeAudioData(
      copy,
      (decoded) => resolve(decoded),
      (err) => reject(err),
    );
  });
}
