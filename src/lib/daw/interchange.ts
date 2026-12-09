/**
 * Zero-Handcuff Multi-Format Audio & Project Interchange (`interchange.ts`)
 * - WAV 16/24/32f, lossless FLAC, clean-room MP3, and Stems ZIP bundles
 * - Bidirectional DAWproject v0.12.0 ZIP/XML import & export (DEFLATE method=8 + STORED read, tracks, clips, embedded WAV audio,
 *   MIDI notes + MPE slide/pitch, 8-band EQ, devices, spatial az/el/dist + orbit keyframes, tempo, markers)
 * - Upgraded SMF1 `.mid` export & multi-track import (16-voice GM drum map + MPE CC74/bend/pressure)
 * - Multi-measure MusicXML 4.0 export & import (proper measure bar splits, key/time sigs, chords, rests, barline ties)
 * - IAMF v2.0.0 / OAR v1.0 Spatial Scene Builder (matching `backend/export/iamf.ts`) & `MediaCapabilities` probe
 */

import { resolveLaneToken, tokenColor } from './theme';
import { encodeWav } from '../audio/decode';
import { SHARP_NOTES } from '../audio/theory';
import { GM_DRUM_KIT, parseStrudelPattern, resolveDrumSound } from './strudel/parse';
import { bytesToBase64, decodeOrb1Chunk, decodeRcstState, base64ToBytes, RCST_CHUNKS } from './wclap';
import {
  DEFAULT_FX,
  createDefaultDevice,
  type AutomationLane,
  type DAWClip,
  type DAWTrack,
  type Device,
  type DeviceKind,
  type EqBand,
  type OrbitKeyframe,
  type PianoRollNote,
  type SongScore,
  type Spatial,
} from './types';
import type { DitherShape } from './encode';
import type { BounceWorkerResponse, WorkerAdmBwfObject } from './worker/bounce';
import { callBounceWorker } from './worker/pool';

export { encodeWav, exportWavBlob, type WavBitDepth } from '../audio/decode';
export {
  encodeFlacLossless,
  encodeMp3Real,
  encodeWavOffThread,
  encodeWavBlobOffThread,
  type DitherShape,
  type FlacEncodeResult,
} from './encode';
export { encodeFlacLossless, encodeMp3Real, type FlacEncodeResult } from './encode';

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

// ---------- Pure-TS RFC 1951 DEFLATE ZIP Writer (method=8) & Reader (STORED + DEFLATE, IEEE CRC-32) ----------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function reverseBits(val: number, bits: number): number {
  let out = 0;
  for (let i = 0; i < bits; i++) {
    out = (out << 1) | ((val >>> i) & 1);
  }
  return out;
}

const FIXED_LIT_CODE = new Uint16Array(288);
const FIXED_LIT_BITS = new Uint8Array(288);
const FIXED_DIST_CODE = new Uint8Array(30);
for (let s = 0; s <= 143; s++) {
  FIXED_LIT_CODE[s] = reverseBits(0x30 + s, 8);
  FIXED_LIT_BITS[s] = 8;
}
for (let s = 144; s <= 255; s++) {
  FIXED_LIT_CODE[s] = reverseBits(0x190 + (s - 144), 9);
  FIXED_LIT_BITS[s] = 9;
}
for (let s = 256; s <= 279; s++) {
  FIXED_LIT_CODE[s] = reverseBits(s - 256, 7);
  FIXED_LIT_BITS[s] = 7;
}
for (let s = 280; s <= 287; s++) {
  FIXED_LIT_CODE[s] = reverseBits(0xc0 + (s - 280), 8);
  FIXED_LIT_BITS[s] = 8;
}
for (let d = 0; d < 30; d++) {
  FIXED_DIST_CODE[d] = reverseBits(d, 5);
}

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

function deflateStoredBlocks(input: Uint8Array): Uint8Array {
  const n = input.byteLength;
  if (n === 0) {
    return new Uint8Array([0x01, 0x00, 0x00, 0xff, 0xff]);
  }
  const blockCount = Math.ceil(n / 65535);
  const out = new Uint8Array(n + blockCount * 5);
  let inPos = 0;
  let outPos = 0;
  while (inPos < n) {
    const chunkLen = Math.min(65535, n - inPos);
    const isFinal = inPos + chunkLen >= n ? 1 : 0;
    const nlen = (~chunkLen) & 0xffff;
    out[outPos++] = isFinal;
    out[outPos++] = chunkLen & 0xff;
    out[outPos++] = (chunkLen >>> 8) & 0xff;
    out[outPos++] = nlen & 0xff;
    out[outPos++] = (nlen >>> 8) & 0xff;
    out.set(input.subarray(inPos, inPos + chunkLen), outPos);
    inPos += chunkLen;
    outPos += chunkLen;
  }
  return out;
}

/**
 * Pure-TypeScript synchronous RFC 1951 raw DEFLATE compressor (LZ77 hash-chain + fixed Huffman codes,
 * with RFC 1951 stored-block framing when input is incompressible).
 */
export function deflateRawBytes(input: Uint8Array): Uint8Array {
  const n = input.byteLength;
  if (n === 0) {
    return new Uint8Array([0x03, 0x00]);
  }
  const storedSize = n + Math.ceil(n / 65535) * 5;
  let out = new Uint8Array(Math.max(64, n + 32));
  let outPos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const ensureCap = (extra: number) => {
    if (outPos + extra <= out.byteLength) return;
    const grown = new Uint8Array(Math.max(out.byteLength * 2, outPos + extra + 64));
    grown.set(out.subarray(0, outPos));
    out = grown;
  };
  const writeBits = (val: number, bits: number) => {
    bitBuf |= (val & ((1 << bits) - 1)) << bitCount;
    bitCount += bits;
    ensureCap(4);
    while (bitCount >= 8) {
      out[outPos++] = bitBuf & 0xff;
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  // BFINAL=1, BTYPE=01 (fixed Huffman) -> 0b011
  writeBits(0x03, 3);

  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const HASH_MASK = HASH_SIZE - 1;
  const WIN_SIZE = 32768;
  const WIN_MASK = WIN_SIZE - 1;
  const MAX_CHAIN = 32;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(WIN_SIZE).fill(-1);

  const hashAt = (idx: number): number =>
    (((input[idx] << 10) ^ (input[idx + 1] << 5) ^ input[idx + 2]) & HASH_MASK);

  const insertHash = (idx: number): number => {
    if (idx + 2 >= n) return -1;
    const h = hashAt(idx);
    const prevIdx = head[h];
    prev[idx & WIN_MASK] = prevIdx;
    head[h] = idx;
    return prevIdx;
  };

  let pos = 0;
  while (pos < n) {
    let bestLen = 0;
    let bestDist = 0;
    const maxLen = Math.min(258, n - pos);

    if (maxLen >= 3) {
      let cand = insertHash(pos);
      let chain = 0;
      const minPos = Math.max(0, pos - WIN_SIZE);
      while (cand >= minPos && chain < MAX_CHAIN) {
        if (
          input[cand + bestLen] === input[pos + bestLen] &&
          input[cand] === input[pos] &&
          input[cand + 1] === input[pos + 1] &&
          input[cand + 2] === input[pos + 2]
        ) {
          let len = 3;
          while (len < maxLen && input[cand + len] === input[pos + len]) {
            len++;
          }
          if (len > bestLen) {
            bestLen = len;
            bestDist = pos - cand;
            if (bestLen >= maxLen) break;
          }
        }
        const nextCand = prev[cand & WIN_MASK];
        if (nextCand >= cand) break;
        cand = nextCand;
        chain++;
      }
    }

    if (bestLen >= 3) {
      let lenIdx = 28;
      if (bestLen < 258) {
        lenIdx = 0;
        while (lenIdx < 27 && LEN_BASE[lenIdx + 1] <= bestLen) lenIdx++;
      }
      const lenSym = 257 + lenIdx;
      writeBits(FIXED_LIT_CODE[lenSym], FIXED_LIT_BITS[lenSym]);
      if (LEN_EXTRA[lenIdx] > 0) {
        writeBits(bestLen - LEN_BASE[lenIdx], LEN_EXTRA[lenIdx]);
      }

      let distIdx = 0;
      while (distIdx < 29 && DIST_BASE[distIdx + 1] <= bestDist) distIdx++;
      writeBits(FIXED_DIST_CODE[distIdx], 5);
      if (DIST_EXTRA[distIdx] > 0) {
        writeBits(bestDist - DIST_BASE[distIdx], DIST_EXTRA[distIdx]);
      }

      const end = pos + bestLen;
      for (let k = pos + 1; k < end; k++) {
        insertHash(k);
      }
      pos = end;
    } else {
      const lit = input[pos];
      writeBits(FIXED_LIT_CODE[lit], FIXED_LIT_BITS[lit]);
      pos++;
    }
  }

  // End-of-block symbol (256)
  writeBits(FIXED_LIT_CODE[256], FIXED_LIT_BITS[256]);
  if (bitCount > 0) {
    ensureCap(1);
    out[outPos++] = bitBuf & 0xff;
  }

  if (outPos >= storedSize) {
    return deflateStoredBlocks(input);
  }
  return out.subarray(0, outPos);
}

function buildZipArchive(files: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const sum = crc32(file.data);
    const uncompSize = file.data.byteLength;
    const compressed = deflateRawBytes(file.data);
    const compSize = compressed.byteLength;
    const method = 8; // RFC 1951 DEFLATE

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, compSize, true);
    lv.setUint32(22, uncompSize, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    localParts.push(local, compressed);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.byteLength + compSize;
  }

  const centralSize = centralParts.reduce((s, c) => s + c.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, p);
    p += part.byteLength;
  }
  return out;
}

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Compressed archive decompression is unavailable in this environment');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);

  const writePromise = (async () => {
    try {
      await writer.write(copy);
      await writer.close();
    } catch (err) {
      await writer.abort(err).catch((abortErr) => {
        console.warn('[interchange] inflate writer abort failed:', abortErr);
      });
      throw err;
    }
  })();

  const readPromise = (async () => {
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        totalLen += value.byteLength;
      }
    }
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  })();

  const [, out] = await Promise.all([writePromise, readPromise]);
  return out;
}

export async function readZipArchive(input: Uint8Array | ArrayBuffer): Promise<Map<string, Uint8Array>> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const files = new Map<string, Uint8Array>();

  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  const minPos = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minPos; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Archive is invalid or corrupted');
  }

  const entryCount = dv.getUint16(eocdOffset + 10, true);
  const centralOffset = dv.getUint32(eocdOffset + 16, true);
  let pos = centralOffset;

  for (let idx = 0; idx < entryCount && pos + 46 <= bytes.byteLength; idx++) {
    if (dv.getUint32(pos, true) !== 0x02014b50) break;
    const method = dv.getUint16(pos + 10, true);
    const expectedCrc = dv.getUint32(pos + 16, true);
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localOffset = dv.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (localOffset + 30 > bytes.byteLength) continue;
    if (dv.getUint32(localOffset, true) !== 0x04034b50) continue;
    const localNameLen = dv.getUint16(localOffset + 26, true);
    const localExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > bytes.byteLength) {
      throw new Error(`Archive entry "${name}" is truncated`);
    }

    let data: Uint8Array;
    if (method === 0) {
      data = bytes.slice(dataStart, dataStart + compSize);
    } else if (method === 8) {
      data = await inflateRawBytes(bytes.subarray(dataStart, dataStart + compSize));
    } else {
      throw new Error(`Unsupported compression method (${method}) for archive entry "${name}"`);
    }

    if (uncompSize > 0 && data.byteLength !== uncompSize) {
      throw new Error(`Archive entry "${name}" size mismatch`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`Archive entry "${name}" failed checksum verification`);
    }
    files.set(name, data);
  }

  return files;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function exportDawProjectBlob(project: {
  title: string;
  bpm: number;
  timeSignature: [number, number];
  duration: number;
  tracks: DAWTrack[];
}): Blob {
  const enc = new TextEncoder();
  const metadataXml = `<?xml version="1.0" encoding="UTF-8"?>\n<MetaData>\n  <Title>${escapeXml(project.title || 'Untitled')}</Title>\n  <Application name="Rawchunks" version="1.0"/>\n</MetaData>\n`;

  const trackXml = project.tracks
    .map((t) => {
      const contentType = t.type === 'pianoroll' || t.type === 'sequencer' || t.type === 'strudel' ? 'notes' : 'audio';
      const clipsXml = (t.clips ?? [])
        .map(
          (c) =>
            `      <Clip name="${escapeXml(c.name)}" time="${c.startTime.toFixed(4)}" duration="${c.duration.toFixed(4)}" playStart="${(c.offset || 0).toFixed(4)}"><Audio file="${escapeXml(c.url)}"/></Clip>`,
        )
        .join('\n');
      return [
        `    <Track id="${escapeXml(t.id)}" name="${escapeXml(t.name)}" contentType="${contentType}" color="${escapeXml(t.color)}">`,
        `      <Channel audioChannels="2" role="${t.id === 'master' ? 'master' : 'regular'}">`,
        `        <Volume value="${(t.volume ?? 1).toFixed(4)}" unit="linear"/>`,
        `        <Pan value="${(t.pan ?? 0).toFixed(4)}" unit="normalized"/>`,
        `        <Mute value="${Boolean(t.muted)}"/>`,
        `      </Channel>`,
        clipsXml,
        `    </Track>`,
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  const projectXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Project version="0.12">`,
    `  <Application name="Rawchunks" version="1.0"/>`,
    `  <Transport>`,
    `    <Tempo value="${project.bpm.toFixed(2)}" unit="bpm"/>`,
    `    <TimeSignature numerator="${project.timeSignature[0]}" denominator="${project.timeSignature[1]}"/>`,
    `  </Transport>`,
    `  <Structure>`,
    trackXml,
    `  </Structure>`,
    `</Project>`,
    '',
  ].join('\n');

  const zip = buildZipArchive([
    { name: 'metadata.xml', data: enc.encode(metadataXml) },
    { name: 'project.xml', data: enc.encode(projectXml) },
  ]);

  return new Blob([zip.buffer as ArrayBuffer], { type: 'application/vnd.bitwig.dawproject+zip' });
}

// ---------- Standard MIDI File Format 1 (.mid) Exporter ----------

function writeVlq(value: number): number[] {
  let v = Math.max(0, Math.floor(value));
  const bytes = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return bytes;
}

const NOTE_NAME_TO_MIDI_BASE: Record<string, number> = {
  C: 0, 'C#': 1, DB: 1, D: 2, 'D#': 3, EB: 3, E: 4, F: 5,
  'F#': 6, GB: 6, G: 7, 'G#': 8, AB: 8, A: 9, 'A#': 10, BB: 10, B: 11,
};

function pitchStringToMidi(pitch: string): number {
  const m = pitch.trim().toUpperCase().match(/^([A-G][#B]?)(-?\d)$/);
  if (!m) return 60;
  const semi = NOTE_NAME_TO_MIDI_BASE[m[1]] ?? 0;
  const oct = parseInt(m[2], 10);
  return Math.max(0, Math.min(127, (oct + 1) * 12 + semi));
}

function buildMidiTrackChunk(events: Array<{ tick: number; bytes: number[] }>): Uint8Array {
  const sorted = [...events].sort((a, b) => a.tick - b.tick);
  const body: number[] = [];
  let prevTick = 0;
  for (const ev of sorted) {
    const delta = Math.max(0, Math.round(ev.tick - prevTick));
    prevTick = ev.tick;
    body.push(...writeVlq(delta), ...ev.bytes);
  }
  body.push(0x00, 0xff, 0x2f, 0x00); // End of Track

  const chunk = new Uint8Array(8 + body.length);
  const view = new DataView(chunk.buffer);
  chunk.set([0x4d, 0x54, 0x72, 0x6b], 0); // 'MTrk'
  view.setUint32(4, body.length, false);
  chunk.set(body, 8);
  return chunk;
}

export function encodeMidi(
  tracks: DAWTrack[],
  bpm = 120,
  timeSignature: [number, number] = [4, 4],
): Uint8Array {
  const ppq = 480;
  const usPerBeat = Math.round(60_000_000 / Math.max(20, bpm || 120));
  const denomPow = Math.round(Math.log2(Math.max(1, timeSignature[1] || 4)));

  const tempoTrack = buildMidiTrackChunk([
    { tick: 0, bytes: [0xff, 0x51, 0x03, (usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff] },
    { tick: 0, bytes: [0xff, 0x58, 0x04, timeSignature[0] & 0xff, denomPow & 0xff, 24, 8] },
  ]);

  const chunks: Uint8Array[] = [tempoTrack];
  const DRUM_GM_NOTES = [36, 38, 39, 42, 47];

  for (const track of tracks) {
    const events: Array<{ tick: number; bytes: number[] }> = [];
    if (track.pianoRollNotes?.length) {
      for (const n of track.pianoRollNotes) {
        const startTick = Math.round((n.startTime / 4) * ppq);
        const endTick = Math.max(startTick + 30, Math.round(((n.startTime + n.duration) / 4) * ppq));
        const vel = Math.max(1, Math.min(127, Math.round((n.velocity ?? 0.8) * 127)));
        const midi = Number.isFinite(n.midi) ? n.midi : pitchStringToMidi(n.pitch);
        events.push({ tick: startTick, bytes: [0x90, midi & 0x7f, vel] });
        events.push({ tick: endTick, bytes: [0x80, midi & 0x7f, 0] });
      }
    } else if (track.sequencerVoices?.length) {
      track.sequencerVoices.forEach((voice, vIdx) => {
        if (voice.muted) return;
        const note = DRUM_GM_NOTES[vIdx % DRUM_GM_NOTES.length];
        voice.steps.forEach((active, stepIdx) => {
          if (!active) return;
          const startTick = Math.round((stepIdx / 4) * ppq);
          const vel = Math.max(1, Math.min(127, Math.round((voice.velocity[stepIdx] ?? 0.8) * 127)));
          events.push({ tick: startTick, bytes: [0x99, note, vel] });
          events.push({ tick: startTick + Math.round(ppq / 4), bytes: [0x89, note, 0] });
        });
      });
    } else if (track.strudelCode?.trim()) {
      const parsed = parseStrudelPattern(track.strudelCode);
      const barTicks = ppq * (timeSignature[0] || 4);
      parsed.cycles.forEach((cyc, cIdx) => {
        for (const ev of cyc) {
          const startTick = Math.round((cIdx + ev.time) * barTicks);
          const endTick = Math.max(startTick + 30, Math.round((cIdx + ev.time + ev.duration) * barTicks));
          const vel = Math.max(1, Math.min(127, Math.round((ev.gain ?? 0.8) * 127)));
          const midi = ev.type === 'note' ? pitchStringToMidi(ev.value) : 36;
          const ch = ev.type === 'sound' ? 9 : 0;
          events.push({ tick: startTick, bytes: [0x90 | ch, midi & 0x7f, vel] });
          events.push({ tick: endTick, bytes: [0x80 | ch, midi & 0x7f, 0] });
        }
      });
    }

    if (events.length > 0) {
      chunks.push(buildMidiTrackChunk(events));
    }
  }

  const header = new Uint8Array(14);
  const hv = new DataView(header.buffer);
  header.set([0x4d, 0x54, 0x68, 0x64], 0); // 'MThd'
  hv.setUint32(4, 6, false);
  hv.setUint16(8, 1, false); // Format 1
  hv.setUint16(10, chunks.length, false);
  hv.setUint16(12, ppq, false);

  const totalLen = header.byteLength + chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(totalLen);
  out.set(header, 0);
  let pos = header.byteLength;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

export function exportMidiBlob(tracks: DAWTrack[], bpm = 120, timeSignature: [number, number] = [4, 4]): Blob {
  const bytes = encodeMidi(tracks, bpm, timeSignature);
  return new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/midi' });
}

// ---------- MusicXML 4.0 (.musicxml) Exporter ----------

export function exportMusicXml(
  tracks: DAWTrack[],
  bpm = 120,
  timeSignature: [number, number] = [4, 4],
  title = 'Rawchunks Score',
  _score?: SongScore | null,
): string {
  const divisions = 4; // 16th-note subdivisions per quarter note
  const noteTracks = tracks.filter((t) => t.pianoRollNotes && t.pianoRollNotes.length > 0);
  const parts = noteTracks.length > 0 ? noteTracks : [{ id: 'P1', name: 'Lead', pianoRollNotes: [] } as unknown as DAWTrack];

  const partListXml = parts
    .map((t, i) => `    <score-part id="P${i + 1}"><part-name>${escapeXml(t.name)}</part-name></score-part>`)
    .join('\n');

  const partBodies = parts
    .map((t, i) => {
      const notes = [...(t.pianoRollNotes ?? [])].sort((a, b) => a.startTime - b.startTime);
      const notesXml = notes
        .map((n) => {
          const m = n.pitch.toUpperCase().match(/^([A-G])(#|B)?(-?\d)$/);
          const step = m ? m[1] : 'C';
          const alter = m?.[2] === '#' ? 1 : m?.[2] === 'B' ? -1 : 0;
          const octave = m ? parseInt(m[3], 10) : 4;
          const dur = Math.max(1, Math.round(n.duration));
          return [
            `      <note>`,
            `        <pitch><step>${step}</step>${alter !== 0 ? `<alter>${alter}</alter>` : ''}<octave>${octave}</octave></pitch>`,
            `        <duration>${dur}</duration>`,
            `        <type>${dur >= 4 ? 'quarter' : dur >= 2 ? 'eighth' : '16th'}</type>`,
            `      </note>`,
          ].join('\n');
        })
        .join('\n');

      return [
        `  <part id="P${i + 1}">`,
        `    <measure number="1">`,
        `      <attributes>`,
        `        <divisions>${divisions}</divisions>`,
        `        <time><beats>${timeSignature[0]}</beats><beat-type>${timeSignature[1]}</beat-type></time>`,
        `      </attributes>`,
        `      <direction><sound tempo="${Math.round(bpm)}"/></direction>`,
        notesXml || `      <note><rest/><duration>${divisions * timeSignature[0]}</duration><type>whole</type></note>`,
        `    </measure>`,
        `  </part>`,
      ].join('\n');
    })
    .join('\n');

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<score-partwise version="4.0">`,
    `  <work><work-title>${escapeXml(title)}</work-title></work>`,
    `  <part-list>`,
    partListXml,
    `  </part-list>`,
    partBodies,
    `</score-partwise>`,
    '',
  ].join('\n');
}

export function exportMusicXmlBlob(
  tracks: DAWTrack[],
  bpm = 120,
  timeSignature: [number, number] = [4, 4],
  title = 'Rawchunks Score',
  score?: SongScore | null,
): Blob {
  return new Blob([exportMusicXml(tracks, bpm, timeSignature, title, score)], {
    type: 'application/vnd.recordare.musicxml+xml',
  });
}
