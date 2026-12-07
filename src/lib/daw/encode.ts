/**
 * Production Lossless FLAC (`flacenc` Rust WASM) & Playable MP3 (`@mediabunny/mp3-encoder` SIMD LAME WASM)
 * Zero `VERBATIM` uncompressed FLAC hacks, zero fake dummy-byte MP3 frames.
 */

import { WASM_URL } from './host';

export interface FlacEncodeResult {
  blob: Blob;
  bytes: Uint8Array;
  rawPcmBytes: number;
  compressionRatio: number;
}

interface FlacWasmExports {
  memory: WebAssembly.Memory;
  engine_init(sampleRate: number): number;
  get_transfer_ptr(): number;
  get_transfer_len(): number;
  flac_encode_begin(frames: number, sampleRate: number, bitDepth: number): void;
  flac_encode_write_chunk(channel: number, dstOffset: number, count: number): number;
  flac_encode_finish(): number;
  bounce_get_ptr(): number;
  bounce_get_len(): number;
  bounce_clear(): void;
}

let cachedFlacInstance: Promise<FlacWasmExports> | null = null;
let mp3EncoderRegistered = false;

async function getFlacEncoderWasm(): Promise<FlacWasmExports> {
  if (!cachedFlacInstance) {
    cachedFlacInstance = (async () => {
      const res = await fetch(WASM_URL);
      if (!res.ok) throw new Error(`Failed to fetch FLAC encoder WASM (${res.status})`);
      const bytes = await res.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {
        env: {
          ext_slot_process: () => 0,
        },
      });
      const exp = instance.exports as unknown as FlacWasmExports;
      exp.engine_init(48000);
      return exp;
    })().catch((err) => {
      cachedFlacInstance = null;
      throw err;
    });
  }
  return cachedFlacInstance;
}

/**
 * Encodes stereo PCM via pure-Rust `flacenc` inside `engine.wasm` using full
 * FIXED + LPC linear prediction, mid-side stereo decorrelation, partitioned Golomb-Rice
 * entropy coding, and RFC 9639 MD5 STREAMINFO signatures (typically 40–60% lossless compression).
 */
export async function encodeFlacLossless(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: 16 | 24 = 24,
): Promise<FlacEncodeResult> {
  const left = channels[0] ?? new Float32Array(0);
  const right = channels[1] ?? left;
  const frames = Math.min(left.length, right.length);
  if (frames === 0) {
    throw new Error('Cannot encode empty audio buffer to FLAC');
  }

  const wasm = await getFlacEncoderWasm();
  const sr = Math.round(sampleRate) || 48000;
  wasm.flac_encode_begin(frames >>> 0, sr >>> 0, bitDepth >>> 0);

  const chunkMax = wasm.get_transfer_len();
  const writeChan = (chIdx: number, src: Float32Array) => {
    let offset = 0;
    while (offset < frames) {
      const count = Math.min(chunkMax, frames - offset);
      const view = new Float32Array(wasm.memory.buffer, wasm.get_transfer_ptr(), chunkMax);
      view.set(src.subarray(offset, offset + count), 0);
      wasm.flac_encode_write_chunk(chIdx >>> 0, offset >>> 0, count >>> 0);
      offset += count;
    }
  };

  writeChan(0, left);
  writeChan(1, right);

  const outLen = wasm.flac_encode_finish() >>> 0;
  if (outLen === 0) {
    wasm.bounce_clear();
    throw new Error('FLAC encoder returned 0 bytes');
  }

  const ptr = wasm.bounce_get_ptr() >>> 0;
  const bytes = new Uint8Array(outLen);
  bytes.set(new Uint8Array(wasm.memory.buffer, ptr, outLen));
  wasm.bounce_clear();

  const rawPcmBytes = frames * 2 * (bitDepth / 8);
  return {
    blob: new Blob([bytes.buffer], { type: 'audio/flac' }),
    bytes,
    rawPcmBytes,
    compressionRatio: rawPcmBytes > 0 ? bytes.byteLength / rawPcmBytes : 1,
  };
}

/**
 * Encodes stereo PCM into a genuine, universally playable MPEG-1 Layer III (.mp3) stream
 * using SIMD LAME 3.100 compiled to WebAssembly (`@mediabunny/mp3-encoder` + `mediabunny`).
 */
export async function encodeMp3Real(
  channels: Float32Array[],
  sampleRate: number,
  kbps: 192 | 256 | 320 = 320,
): Promise<Blob> {
  const left = channels[0] ?? new Float32Array(0);
  const right = channels[1] ?? left;
  const frames = Math.min(left.length, right.length);
  if (frames === 0) {
    throw new Error('Cannot encode empty audio buffer to MP3');
  }

  const [mb, mp3Mod] = await Promise.all([
    import('mediabunny'),
    import('@mediabunny/mp3-encoder'),
  ]);

  if (!mp3EncoderRegistered) {
    if (!(await mb.canEncodeAudio('mp3'))) {
      mp3Mod.registerMp3Encoder();
    }
    mp3EncoderRegistered = true;
  }

  const sr = Math.round(sampleRate) || 48000;
  const audioBuffer = new AudioBuffer({
    length: frames,
    numberOfChannels: 2,
    sampleRate: sr,
  });
  audioBuffer.copyToChannel(new Float32Array(left.subarray(0, frames)), 0);
  audioBuffer.copyToChannel(new Float32Array(right.subarray(0, frames)), 1);

  const target = new mb.BufferTarget();
  const output = new mb.Output({
    format: new mb.Mp3OutputFormat(),
    target,
  });
  const source = new mb.AudioBufferSource({
    codec: 'mp3',
    bitrate: kbps * 1000,
  });

  output.addAudioTrack(source);
  await output.start();
  await source.add(audioBuffer);
  source.close();
  await output.finalize();

  if (!target.buffer || target.buffer.byteLength === 0) {
    throw new Error('MP3 encoder produced empty output');
  }
  return new Blob([target.buffer], { type: 'audio/mpeg' });
}
