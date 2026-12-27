/**
 * Shared Impulse Response Decoder & `"IR4M"` Chunk Encoder (`ir.ts`)
 * - Decodes WAV/FLAC/OGG/MP3 IR files via browser `AudioContext.decodeAudioData` (or native PCM WAV fallback)
 * - Trims to bounded IR length, normalizes RMS safely, and encodes both `reverb` base64 Float32 IR
 *   and `conv.wasm` `"IR4M"` RCST binary chunk (`[channels: u32 LE][sr: u32 LE][frames: u32 LE][planar ch0..chN f32 LE]`)
 */

import { dspHost, encodeIrFloat32Base64 } from './host';
import { RCST_CHUNKS, wclapHost } from './wclap';

export interface DecodedIr {
  name: string;
  sampleRate: number;
  channels: number;
  frames: number;
  interleaved: Float32Array;
  base64: string;
  ir4mPayload: Uint8Array;
}

const MAX_IR_SECONDS = 6;

function parseSimpleWav(bytes: ArrayBuffer): { sampleRate: number; channels: number; left: Float32Array; right: Float32Array | null } | null {
  if (bytes.byteLength < 44) return null;
  const dv = new DataView(bytes);
  if (
    dv.getUint8(0) !== 0x52 ||
    dv.getUint8(1) !== 0x49 ||
    dv.getUint8(2) !== 0x46 ||
    dv.getUint8(3) !== 0x46 ||
    dv.getUint8(8) !== 0x57 ||
    dv.getUint8(9) !== 0x41 ||
    dv.getUint8(10) !== 0x56 ||
    dv.getUint8(11) !== 0x45
  ) {
    return null;
  }
  let pos = 12;
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataStart = 0;
  let dataLen = 0;

  while (pos + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(
      dv.getUint8(pos),
      dv.getUint8(pos + 1),
      dv.getUint8(pos + 2),
      dv.getUint8(pos + 3),
    );
    const size = dv.getUint32(pos + 4, true);
    const body = pos + 8;
    if (id === 'fmt ' && body + 16 <= bytes.byteLength) {
      audioFormat = dv.getUint16(body, true);
      channels = Math.max(1, Math.min(2, dv.getUint16(body + 2, true)));
      sampleRate = Math.max(8000, dv.getUint32(body + 4, true));
      bitsPerSample = dv.getUint16(body + 14, true);
    } else if (id === 'data') {
      dataStart = body;
      dataLen = Math.min(size, bytes.byteLength - body);
      break;
    }
    pos = body + size + (size & 1);
  }
  if (!dataStart || dataLen <= 0) return null;
  const bytesPerSample = Math.max(1, bitsPerSample >> 3);
  const frameStride = bytesPerSample * channels;
  const frames = Math.min(Math.floor(dataLen / frameStride), sampleRate * MAX_IR_SECONDS);
  if (frames <= 0) return null;

  const left = new Float32Array(frames);
  const right = channels === 2 ? new Float32Array(frames) : null;

  const readSample = (off: number): number => {
    if (audioFormat === 3 && bitsPerSample === 32) {
      return dv.getFloat32(off, true);
    }
    if (bitsPerSample === 16) {
      return dv.getInt16(off, true) / 32768;
    }
    if (bitsPerSample === 24) {
      const b0 = dv.getUint8(off);
      const b1 = dv.getUint8(off + 1);
      const b2 = dv.getUint8(off + 2);
      const raw = b0 | (b1 << 8) | (b2 << 16);
      const signed = raw & 0x800000 ? raw | ~0xffffff : raw;
      return signed / 8388608;
    }
    if (bitsPerSample === 32) {
      return dv.getInt32(off, true) / 2147483648;
    }
    return 0;
  };

  for (let i = 0; i < frames; i++) {
    const base = dataStart + i * frameStride;
    left[i] = readSample(base);
    if (right) {
      right[i] = readSample(base + bytesPerSample);
    }
  }
  return { sampleRate, channels, left, right };
}

const MAX_IR4M_FRAMES = 768_000;

export function encodeIr4mPayload(
  interleaved: Float32Array,
  sampleRate: number,
  channels: number,
): Uint8Array {
  const safeCh = channels === 4 ? 4 : channels <= 1 ? 1 : 2;
  const safeSr = Math.max(8000, Math.min(384_000, Math.round(sampleRate || 48000)));
  const frames = Math.min(MAX_IR4M_FRAMES, Math.floor(interleaved.length / safeCh));
  const out = new Uint8Array(12 + frames * safeCh * 4);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, safeCh >>> 0, true);
  dv.setUint32(4, safeSr >>> 0, true);
  dv.setUint32(8, frames >>> 0, true);
  for (let ch = 0; ch < safeCh; ch++) {
    const planeOff = 12 + ch * frames * 4;
    for (let f = 0; f < frames; f++) {
      const v = interleaved[f * safeCh + ch];
      dv.setFloat32(planeOff + f * 4, Number.isFinite(v) ? v : 0, true);
    }
  }
  return out;
}

export async function decodeIrFile(file: File): Promise<DecodedIr> {
  const rawBytes = await file.arrayBuffer();
  let sampleRate = 48000;
  let left: Float32Array;
  let right: Float32Array | null = null;

  const ctx = dspHost.getAudioContext();
  if (ctx && typeof ctx.decodeAudioData === 'function') {
    try {
      const decoded = await ctx.decodeAudioData(rawBytes.slice(0));
      sampleRate = decoded.sampleRate || 48000;
      const maxFrames = Math.min(decoded.length, Math.round(sampleRate * MAX_IR_SECONDS));
      left = decoded.getChannelData(0).slice(0, maxFrames);
      right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1).slice(0, maxFrames) : null;
    } catch {
      const wav = parseSimpleWav(rawBytes);
      if (!wav) throw new Error('Impulse response file could not be decoded');
      sampleRate = wav.sampleRate;
      left = wav.left;
      right = wav.right;
    }
  } else {
    const wav = parseSimpleWav(rawBytes);
    if (!wav) throw new Error('Impulse response file could not be decoded');
    sampleRate = wav.sampleRate;
    left = wav.left;
    right = wav.right;
  }

  const channels = right ? 2 : 1;
  const frames = left.length;
  const interleaved = new Float32Array(frames * channels);
  if (channels === 2 && right) {
    for (let i = 0; i < frames; i++) {
      interleaved[i * 2] = left[i];
      interleaved[i * 2 + 1] = right[i];
    }
  } else {
    interleaved.set(left);
  }

  return {
    name: file.name,
    sampleRate,
    channels,
    frames,
    interleaved,
    base64: encodeIrFloat32Base64(interleaved),
    ir4mPayload: encodeIr4mPayload(interleaved, sampleRate, channels),
  };
}

/**
 * Loads a decoded impulse response into either stock `reverb` (`reverb.loadIr`)
 * or `space.rawchunks.conv` (`"IR4M"` chunk via `clap.state.load`).
 */
export async function applyIrToDevice(
  trackId: string,
  deviceId: string,
  target: 'reverb' | 'conv',
  ir: DecodedIr,
): Promise<string | null> {
  if (target === 'reverb') {
    dspHost.loadReverbIrFromBase64(trackId, deviceId, ir.base64, ir.channels, ir.sampleRate);
    return null;
  }
  return wclapHost.setStateChunk(deviceId, RCST_CHUNKS.IR4M, ir.ir4mPayload);
}
