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

function sanitizeZipEntryName(raw: string, fallback: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    const ok =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 45 ||
      c === 95;
    out += ok ? raw[i].toLowerCase() : '-';
  }
  let start = 0;
  let end = out.length;
  while (start < end && out.charCodeAt(start) === 45) start += 1;
  while (end > start && out.charCodeAt(end - 1) === 45) end -= 1;
  return out.slice(start, end) || fallback;
}

/**
 * Bundles rendered stereo stems into an uncompressed ZIP archive ready for download.
 */
export function buildStemsZipBlob(
  stems: ReadonlyArray<{ name: string; wavBytes: Uint8Array }>,
): Blob {
  const entries = stems.map((stem, idx) => ({
    name: `stems/${String(idx + 1).padStart(2, '0')}-${sanitizeZipEntryName(stem.name, `stem-${idx + 1}`)}.wav`,
    data: stem.wavBytes,
  }));
  const zip = buildZipArchive(entries);
  return new Blob([zip.buffer as ArrayBuffer], { type: 'application/zip' });
}

// ---------- Deterministic XML Escaping & Lightweight DOM Parser (Zero Regex, Works in Node & Browser) ----------

function escapeXml(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else if (ch === "'") out += '&apos;';
    else out += ch;
  }
  return out;
}

function unescapeXml(value: string): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    if (value[i] === '&') {
      const semi = value.indexOf(';', i + 1);
      if (semi > i) {
        const entity = value.slice(i + 1, semi);
        if (entity === 'amp') out += '&';
        else if (entity === 'lt') out += '<';
        else if (entity === 'gt') out += '>';
        else if (entity === 'quot') out += '"';
        else if (entity === 'apos') out += "'";
        else if (entity.startsWith('#x')) {
          const cp = parseInt(entity.slice(2), 16);
          out += Number.isFinite(cp) ? String.fromCodePoint(cp) : value.slice(i, semi + 1);
        } else if (entity.startsWith('#')) {
          const cp = parseInt(entity.slice(1), 10);
          out += Number.isFinite(cp) ? String.fromCodePoint(cp) : value.slice(i, semi + 1);
        } else {
          out += value.slice(i, semi + 1);
        }
        i = semi + 1;
        continue;
      }
    }
    out += value[i++];
  }
  return out;
}

interface XmlElement {
  tag: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text: string;
}

function parseXmlDocument(xml: string): XmlElement | null {
  const len = xml.length;
  let pos = 0;
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;

  const isWs = (ch: string) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      if (stack.length > 0) {
        stack[stack.length - 1].text += unescapeXml(xml.slice(pos));
      }
      break;
    }
    if (lt > pos && stack.length > 0) {
      stack[stack.length - 1].text += unescapeXml(xml.slice(pos, lt));
    }
    if (xml.startsWith('<!--', lt)) {
      const endComment = xml.indexOf('-->', lt + 4);
      pos = endComment >= 0 ? endComment + 3 : len;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const endPi = xml.indexOf('?>', lt + 2);
      pos = endPi >= 0 ? endPi + 2 : len;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const endCdata = xml.indexOf(']]>', lt + 9);
      const body = endCdata >= 0 ? xml.slice(lt + 9, endCdata) : xml.slice(lt + 9);
      if (stack.length > 0) stack[stack.length - 1].text += body;
      pos = endCdata >= 0 ? endCdata + 3 : len;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      const endDecl = xml.indexOf('>', lt + 2);
      pos = endDecl >= 0 ? endDecl + 1 : len;
      continue;
    }
    if (xml[lt + 1] === '/') {
      const gt = xml.indexOf('>', lt + 2);
      if (stack.length > 0) stack.pop();
      pos = gt >= 0 ? gt + 1 : len;
      continue;
    }

    // Open tag
    let p = lt + 1;
    while (p < len && !isWs(xml[p]) && xml[p] !== '>' && xml[p] !== '/') p++;
    const tag = xml.slice(lt + 1, p);
    const attrs: Record<string, string> = {};
    let selfClosing = false;

    while (p < len) {
      while (p < len && isWs(xml[p])) p++;
      if (p >= len) break;
      if (xml[p] === '/' && xml[p + 1] === '>') {
        selfClosing = true;
        p += 2;
        break;
      }
      if (xml[p] === '>') {
        p += 1;
        break;
      }
      const attrStart = p;
      while (p < len && !isWs(xml[p]) && xml[p] !== '=' && xml[p] !== '>' && xml[p] !== '/') p++;
      const attrName = xml.slice(attrStart, p);
      while (p < len && isWs(xml[p])) p++;
      let attrVal = '';
      if (xml[p] === '=') {
        p++;
        while (p < len && isWs(xml[p])) p++;
        const quote = xml[p];
        if (quote === '"' || quote === "'") {
          p++;
          const valStart = p;
          while (p < len && xml[p] !== quote) p++;
          attrVal = unescapeXml(xml.slice(valStart, p));
          if (p < len) p++;
        } else {
          const valStart = p;
          while (p < len && !isWs(xml[p]) && xml[p] !== '>' && xml[p] !== '/') p++;
          attrVal = unescapeXml(xml.slice(valStart, p));
        }
      }
      if (attrName) attrs[attrName] = attrVal;
    }

    const node: XmlElement = { tag, attrs, children: [], text: '' };
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else if (!root) {
      root = node;
    }
    if (!selfClosing) {
      stack.push(node);
    }
    pos = p;
  }

  return root;
}

function findChild(el: XmlElement | null | undefined, tag: string): XmlElement | undefined {
  return el?.children.find((c) => c.tag === tag);
}

function findChildren(el: XmlElement | null | undefined, tag: string): XmlElement[] {
  return el ? el.children.filter((c) => c.tag === tag) : [];
}

// ---------- Bidirectional DAWproject v1.0 Import & Export ----------

export interface DawProjectMarker {
  name: string;
  time: number;
  color?: string;
}

export interface MpeNote extends PianoRollNote {
  channel?: number;
  pitchBend?: number;
  slide?: number;
  pressure?: number;
}

export interface DawProjectExportInput {
  title: string;
  bpm: number;
  timeSignature: [number, number];
  duration: number;
  tracks: DAWTrack[];
  markers?: DawProjectMarker[];
  audioAssets?: Record<string, Uint8Array>;
}

export interface ImportedDawProject {
  version: string;
  title: string;
  bpm: number;
  timeSignature: [number, number];
  duration: number;
  tracks: DAWTrack[];
  markers: DawProjectMarker[];
  audioFiles: Record<string, Uint8Array>;
}

function audioBufferToWavBytes(buf: AudioBuffer): Uint8Array {
  const chs: Float32Array[] = [];
  for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) {
    chs.push(buf.getChannelData(c));
  }
  const wavAb = encodeWav(chs, buf.sampleRate, 24);
  return new Uint8Array(wavAb);
}

function serializeEqBandsXml(bands: readonly EqBand[], hpfHz = 0, linearPhase = false): string {
  const bandLines = bands.map(
    (b, idx) =>
      `        <Band index="${idx}" id="${escapeXml(b.id)}" label="${escapeXml(b.label)}" type="${escapeXml(b.type)}" freq="${b.freq.toFixed(2)}" gain="${b.gainDb.toFixed(3)}" q="${b.q.toFixed(3)}" enabled="${Boolean(b.enabled)}" mode="${escapeXml(b.mode ?? 'stereo')}"/>`,
  );
  return [
    `      <Equalizer hpfHz="${hpfHz.toFixed(1)}" linearPhase="${Boolean(linearPhase)}">`,
    ...bandLines,
    `      </Equalizer>`,
  ].join('\n');
}

function serializeDeviceXml(dev: Device): string {
  const paramLines = Object.entries(dev.params ?? {}).map(([k, v]) => {
    if (typeof v === 'boolean') {
      return `          <BoolParameter id="${escapeXml(k)}" value="${v}"/>`;
    }
    if (typeof v === 'number' && Number.isFinite(v)) {
      return `          <RealParameter id="${escapeXml(k)}" value="${v}"/>`;
    }
    return `          <StringParameter id="${escapeXml(k)}" value="${escapeXml(String(v))}"/>`;
  });
  const pluginAttr = dev.pluginId ? ` pluginId="${escapeXml(dev.pluginId)}"` : '';
  const stateAttr = dev.stateBase64 ? ` stateBase64="${escapeXml(dev.stateBase64)}"` : '';
  const presetAttr = dev.preset ? ` preset="${escapeXml(dev.preset)}"` : '';
  return [
    `        <Device id="${escapeXml(dev.id)}" kind="${escapeXml(dev.kind)}" name="${escapeXml(dev.name)}" enabled="${Boolean(dev.enabled)}" bypassed="${Boolean(dev.bypassed)}"${pluginAttr}${presetAttr}${stateAttr}>`,
    ...paramLines,
    `        </Device>`,
  ].join('\n');
}

function serializeSpatialXml(sp: Spatial): string {
  const kfLines = (sp.orbitKeyframes ?? []).map(
    (kf) =>
      `        <OrbitKeyframe time="${kf.time.toFixed(4)}" azimuth="${kf.azimuth.toFixed(2)}" elevation="${kf.elevation.toFixed(2)}" distance="${kf.distance.toFixed(3)}"/>`,
  );
  return [
    `      <Spatial enabled="${Boolean(sp.enabled)}" mode="${escapeXml(sp.mode)}" binaural="${Boolean(sp.binaural)}" azimuth="${sp.azimuth.toFixed(2)}" elevation="${sp.elevation.toFixed(2)}" distance="${sp.distance.toFixed(3)}" spread="${sp.spread.toFixed(3)}" roomSize="${sp.roomSize.toFixed(3)}" roomPreset="${escapeXml(sp.roomPreset || 'studio')}">`,
    ...kfLines,
    `      </Spatial>`,
  ].join('\n');
}

/**
 * Serializes a complete DAWproject v0.12.0 DEFLATE-compressed ZIP archive (with embedded WAV audio
 * where available, MIDI + MPE notes, 8-band EQ, devices, spatial positioning, tempo/time-sig, and markers).
 */
export function exportDawProjectBytes(project: DawProjectExportInput): Uint8Array {
  const enc = new TextEncoder();
  const archiveFiles: Array<{ name: string; data: Uint8Array }> = [];
  const embeddedByUrl = new Map<string, string>();
  let assetCounter = 0;

  const embedAudioForClip = (clip: DAWClip): { filePath: string; external: boolean } => {
    const existing = embeddedByUrl.get(clip.url);
    if (existing) return { filePath: existing, external: false };

    const rawAsset = project.audioAssets?.[clip.url];
    if (rawAsset && rawAsset.byteLength > 0) {
      assetCounter += 1;
      const path = `audio/${String(assetCounter).padStart(2, '0')}-${sanitizeZipEntryName(clip.name || clip.id, `clip-${assetCounter}`)}.wav`;
      archiveFiles.push({ name: path, data: rawAsset });
      embeddedByUrl.set(clip.url, path);
      return { filePath: path, external: false };
    }
    if (clip.buffer) {
      assetCounter += 1;
      const path = `audio/${String(assetCounter).padStart(2, '0')}-${sanitizeZipEntryName(clip.name || clip.id, `clip-${assetCounter}`)}.wav`;
      archiveFiles.push({ name: path, data: audioBufferToWavBytes(clip.buffer) });
      embeddedByUrl.set(clip.url, path);
      return { filePath: path, external: false };
    }
    return { filePath: clip.url, external: true };
  };

  const metadataXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<MetaData>`,
    `  <Title>${escapeXml(project.title || 'Untitled')}</Title>`,
    `  <Application name="RawChunks" version="2.2.0"/>`,
    `</MetaData>`,
    '',
  ].join('\n');

  const trackXml = project.tracks
    .map((t) => {
      const contentType =
        t.type === 'pianoroll' || t.type === 'sequencer' || t.type === 'strudel' ? 'notes' : 'audio';
      const role = t.id === 'master' ? 'master' : t.id.startsWith('group') ? 'group' : 'regular';

      const clipsXml = (t.clips ?? [])
        .map((c) => {
          const audioRef = embedAudioForClip(c);
          const fadeInAttr = c.fadeIn ? ` fadeIn="${c.fadeIn.toFixed(4)}"` : '';
          const fadeOutAttr = c.fadeOut ? ` fadeOut="${c.fadeOut.toFixed(4)}"` : '';
          const gainAttr = c.gainDb ? ` gainDb="${c.gainDb.toFixed(3)}"` : '';
          return `      <Clip id="${escapeXml(c.id)}" name="${escapeXml(c.name)}" time="${c.startTime.toFixed(4)}" duration="${c.duration.toFixed(4)}" playStart="${(c.offset || 0).toFixed(4)}"${fadeInAttr}${fadeOutAttr}${gainAttr}><Audio file="${escapeXml(audioRef.filePath)}" external="${audioRef.external}"/></Clip>`;
        })
        .join('\n');

      const notes = ((t.pianoRollNotes?.length ? t.pianoRollNotes : t.midiNotes) ?? []) as MpeNote[];
      const notesXml =
        notes.length > 0
          ? [
              `      <Notes>`,
              ...notes.map((n) => {
                const chAttr = n.channel !== undefined ? ` channel="${n.channel}"` : '';
                const pbAttr = n.pitchBend !== undefined ? ` pitchBend="${n.pitchBend.toFixed(4)}"` : '';
                const slideAttr = n.slide !== undefined ? ` slide="${n.slide.toFixed(4)}"` : '';
                const pressAttr = n.pressure !== undefined ? ` pressure="${n.pressure.toFixed(4)}"` : '';
                return `        <Note id="${escapeXml(n.id)}" time="${n.startTime.toFixed(4)}" duration="${n.duration.toFixed(4)}" key="${Math.round(n.midi)}" pitch="${escapeXml(n.pitch)}" vel="${(n.velocity ?? 0.8).toFixed(4)}"${chAttr}${pbAttr}${slideAttr}${pressAttr}/>`;
              }),
              `      </Notes>`,
            ].join('\n')
          : '';

      const devicesXml =
        t.devices && t.devices.length > 0
          ? [`      <Devices>`, ...t.devices.map(serializeDeviceXml), `      </Devices>`].join('\n')
          : '';

      const eqDev = t.id === 'master' ? (t.devices ?? []).find((d) => d.kind === 'eq') : undefined;
      const eqXml = eqDev
        ? (() => {
            const p = eqDev.params ?? {};
            const defaultFreqs = [60, 160, 350, 900, 2200, 4800, 8500, 12000];
            const defaultTypes: EqBand['type'][] = [
              'lowshelf', 'peaking', 'peaking', 'peaking', 'peaking', 'peaking', 'peaking', 'highshelf',
            ];
            const defaultLabels = ['SUB', 'LOW', 'L-MID', 'MID', 'PRES', 'HI', 'BRILL', 'AIR'];
            const defaultIds = ['sub', 'low', 'lowmid', 'mid', 'pres', 'hi', 'brill', 'air'];
            const bands: EqBand[] = defaultIds.map((bid, idx) => {
              const n = idx + 1;
              return {
                id: bid,
                label: defaultLabels[idx],
                type: (typeof p[`b${n}Type`] === 'string' ? p[`b${n}Type`] : defaultTypes[idx]) as EqBand['type'],
                freq: typeof p[`b${n}Freq`] === 'number' ? Number(p[`b${n}Freq`]) : defaultFreqs[idx],
                gainDb: typeof p[`b${n}Gain`] === 'number' ? Number(p[`b${n}Gain`]) : 0,
                q: typeof p[`b${n}Q`] === 'number' ? Number(p[`b${n}Q`]) : 1.0,
                enabled: true,
                mode: (typeof p[`b${n}Mode`] === 'string' ? p[`b${n}Mode`] : 'stereo') as EqBand['mode'],
              };
            });
            return serializeEqBandsXml(bands, typeof p.hpfHz === 'number' ? p.hpfHz : 0, Boolean(p.linearPhase));
          })()
        : '';

      const spatialXml = t.spatial ? serializeSpatialXml(t.spatial) : '';

      return [
        `    <Track id="${escapeXml(t.id)}" name="${escapeXml(t.name)}" type="${escapeXml(t.type)}" contentType="${contentType}" color="${escapeXml(t.color)}">`,
        `      <Channel audioChannels="2" role="${role}">`,
        `        <Volume value="${(t.volume ?? 1).toFixed(4)}" unit="linear"/>`,
        `        <Pan value="${(t.pan ?? 0).toFixed(4)}" unit="normalized"/>`,
        `        <Mute value="${Boolean(t.muted)}"/>`,
        `        <Solo value="${Boolean(t.solo)}"/>`,
        `      </Channel>`,
        eqXml,
        devicesXml,
        spatialXml,
        clipsXml,
        notesXml,
        `    </Track>`,
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  const markersXml =
    project.markers && project.markers.length > 0
      ? [
          `  <Arrangement duration="${(project.duration || 0).toFixed(4)}">`,
          `    <Markers>`,
          ...project.markers.map(
            (m) =>
              `      <Marker name="${escapeXml(m.name)}" time="${m.time.toFixed(4)}"${m.color ? ` color="${escapeXml(m.color)}"` : ''}/>`,
          ),
          `    </Markers>`,
          `  </Arrangement>`,
        ].join('\n')
      : `  <Arrangement duration="${(project.duration || 0).toFixed(4)}"/>`;

  const projectXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Project version="0.12.0">`,
    `  <Application name="RawChunks" version="2.2.0"/>`,
    `  <Transport>`,
    `    <Tempo value="${project.bpm.toFixed(2)}" unit="bpm"/>`,
    `    <TimeSignature numerator="${project.timeSignature[0]}" denominator="${project.timeSignature[1]}"/>`,
    `  </Transport>`,
    `  <Structure>`,
    trackXml,
    `  </Structure>`,
    markersXml,
    `</Project>`,
    '',
  ].join('\n');

  return buildZipArchive([
    { name: 'metadata.xml', data: enc.encode(metadataXml) },
    { name: 'project.xml', data: enc.encode(projectXml) },
    ...archiveFiles,
  ]);
}

export function exportDawProjectBlob(project: DawProjectExportInput): Blob {
  const zip = exportDawProjectBytes(project);
  return new Blob([zip.buffer as ArrayBuffer], { type: 'application/vnd.bitwig.dawproject+zip' });
}

/**
 * Parses a `.dawproject` ZIP archive (DEFLATE or STORED) back into full tracks, clips,
 * embedded audio bytes, MIDI + MPE notes, 8-band EQ, devices, spatial metadata, tempo/time-sig, and markers.
 */
export async function importDawProject(
  input: Uint8Array | ArrayBuffer | Blob,
): Promise<ImportedDawProject> {
  const rawBytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(await input.arrayBuffer());

  const files = await readZipArchive(rawBytes);
  const decoder = new TextDecoder();
  const projectBytes = files.get('project.xml');
  if (!projectBytes) {
    throw new Error('Project file is missing project.xml');
  }

  let title = 'Imported Project';
  const metaBytes = files.get('metadata.xml');
  if (metaBytes) {
    const metaRoot = parseXmlDocument(decoder.decode(metaBytes));
    const titleEl = findChild(metaRoot, 'Title');
    if (titleEl?.text.trim()) title = titleEl.text.trim();
  }

  const root = parseXmlDocument(decoder.decode(projectBytes));
  if (!root || root.tag !== 'Project') {
    throw new Error('Invalid project structure');
  }

  const version = root.attrs.version || '0.12.0';
  const transportEl = findChild(root, 'Transport');
  const tempoEl = findChild(transportEl, 'Tempo');
  const tsigEl = findChild(transportEl, 'TimeSignature');
  const bpm = Math.max(20, Math.min(360, Number(tempoEl?.attrs.value) || 120));
  const timeSignature: [number, number] = [
    Math.max(1, Math.min(16, Math.round(Number(tsigEl?.attrs.numerator) || 4))),
    Math.max(1, Math.min(16, Math.round(Number(tsigEl?.attrs.denominator) || 4))),
  ];

  const arrangementEl = findChild(root, 'Arrangement');
  let duration = Number(arrangementEl?.attrs.duration) || 0;
  const markers: DawProjectMarker[] = [];
  const markersEl = findChild(arrangementEl, 'Markers');
  for (const m of findChildren(markersEl, 'Marker')) {
    const t = Number(m.attrs.time);
    if (Number.isFinite(t)) {
      markers.push({
        name: m.attrs.name || 'Marker',
        time: t,
        ...(m.attrs.color ? { color: m.attrs.color } : {}),
      });
    }
  }

  const audioFiles: Record<string, Uint8Array> = {};
  for (const [name, data] of files.entries()) {
    if (name !== 'project.xml' && name !== 'metadata.xml') {
      audioFiles[name] = data;
    }
  }

  const structureEl = findChild(root, 'Structure');
  const tracks: DAWTrack[] = [];

  for (const trEl of findChildren(structureEl, 'Track')) {
    const id = trEl.attrs.id || `track-${tracks.length + 1}`;
    const name = trEl.attrs.name || `Track ${tracks.length + 1}`;
    const contentType = trEl.attrs.contentType || 'audio';
    const rawType = trEl.attrs.type;
    const type: DAWTrack['type'] =
      rawType === 'stem' ||
      rawType === 'sample' ||
      rawType === 'pianoroll' ||
      rawType === 'sequencer' ||
      rawType === 'strudel'
        ? rawType
        : contentType === 'notes'
          ? 'pianoroll'
          : 'stem';

    const chanEl = findChild(trEl, 'Channel');
    const volume = Number(findChild(chanEl, 'Volume')?.attrs.value ?? 1);
    const pan = Number(findChild(chanEl, 'Pan')?.attrs.value ?? 0);
    const muted = findChild(chanEl, 'Mute')?.attrs.value === 'true';
    const solo = findChild(chanEl, 'Solo')?.attrs.value === 'true';

    const clips: DAWClip[] = [];
    for (const cEl of findChildren(trEl, 'Clip')) {
      const audioEl = findChild(cEl, 'Audio');
      const startTime = Number(cEl.attrs.time) || 0;
      const clipDur = Number(cEl.attrs.duration) || 0;
      duration = Math.max(duration, startTime + clipDur);
      clips.push({
        id: cEl.attrs.id || `clip-${clips.length + 1}`,
        name: cEl.attrs.name || 'Clip',
        url: audioEl?.attrs.file || '',
        startTime,
        duration: clipDur,
        offset: Number(cEl.attrs.playStart) || 0,
        ...(cEl.attrs.fadeIn ? { fadeIn: Number(cEl.attrs.fadeIn) } : {}),
        ...(cEl.attrs.fadeOut ? { fadeOut: Number(cEl.attrs.fadeOut) } : {}),
        ...(cEl.attrs.gainDb ? { gainDb: Number(cEl.attrs.gainDb) } : {}),
      });
    }

    const notesEl = findChild(trEl, 'Notes');
    const pianoRollNotes: MpeNote[] = [];
    for (const nEl of findChildren(notesEl, 'Note')) {
      const midi = Math.max(0, Math.min(127, Math.round(Number(nEl.attrs.key) || 60)));
      const note: MpeNote = {
        id: nEl.attrs.id || `note-${pianoRollNotes.length + 1}`,
        pitch: nEl.attrs.pitch || midiToPitchName(midi),
        midi,
        startTime: Number(nEl.attrs.time) || 0,
        duration: Math.max(0.0625, Number(nEl.attrs.duration) || 1),
        velocity: Math.max(0.01, Math.min(1, Number(nEl.attrs.vel) || 0.8)),
        ...(nEl.attrs.channel !== undefined ? { channel: Number(nEl.attrs.channel) } : {}),
        ...(nEl.attrs.pitchBend !== undefined ? { pitchBend: Number(nEl.attrs.pitchBend) } : {}),
        ...(nEl.attrs.slide !== undefined ? { slide: Number(nEl.attrs.slide) } : {}),
        ...(nEl.attrs.pressure !== undefined ? { pressure: Number(nEl.attrs.pressure) } : {}),
      };
      pianoRollNotes.push(note);
    }

    const devicesEl = findChild(trEl, 'Devices');
    const devices: Device[] = [];
    for (const dEl of findChildren(devicesEl, 'Device')) {
      const params: Record<string, number | string | boolean> = {};
      for (const pEl of dEl.children) {
        const pid = pEl.attrs.id;
        if (!pid) continue;
        if (pEl.tag === 'BoolParameter') params[pid] = pEl.attrs.value === 'true';
        else if (pEl.tag === 'RealParameter') params[pid] = Number(pEl.attrs.value) || 0;
        else if (pEl.tag === 'StringParameter') params[pid] = pEl.attrs.value ?? '';
      }
      devices.push({
        id: dEl.attrs.id || `dev-${devices.length + 1}`,
        kind: (dEl.attrs.kind || 'eq') as DeviceKind,
        name: dEl.attrs.name || 'Device',
        enabled: dEl.attrs.enabled !== 'false',
        bypassed: dEl.attrs.bypassed === 'true',
        ...(dEl.attrs.pluginId ? { pluginId: dEl.attrs.pluginId } : {}),
        ...(dEl.attrs.preset ? { preset: dEl.attrs.preset } : {}),
        ...(dEl.attrs.stateBase64 ? { stateBase64: dEl.attrs.stateBase64 } : {}),
        params,
      });
    }

    const eqEl = findChild(trEl, 'Equalizer');
    if (eqEl && id === 'master' && !devices.some((d) => d.kind === 'eq')) {
      const eqDevice = createDefaultDevice('eq');
      eqDevice.name = 'Master EQ';
      eqDevice.params = {
        ...eqDevice.params,
        hpfHz: Number(eqEl.attrs.hpfHz) || 0,
        linearPhase: eqEl.attrs.linearPhase === 'true',
      };
      findChildren(eqEl, 'Band')
        .slice(0, 8)
        .forEach((bEl, idx) => {
          const n = idx + 1;
          eqDevice.params[`b${n}Type`] = bEl.attrs.type || 'peaking';
          eqDevice.params[`b${n}Mode`] = bEl.attrs.mode || 'stereo';
          eqDevice.params[`b${n}Freq`] = Number(bEl.attrs.freq) || 1000;
          eqDevice.params[`b${n}Gain`] = bEl.attrs.enabled !== 'false' ? Number(bEl.attrs.gain) || 0 : 0;
          eqDevice.params[`b${n}Q`] = Number(bEl.attrs.q) || 1.0;
        });
      devices.unshift(eqDevice);
    }

    const spEl = findChild(trEl, 'Spatial');
    let spatial: Spatial | undefined;
    if (spEl) {
      const orbitKeyframes: OrbitKeyframe[] = findChildren(spEl, 'OrbitKeyframe').map((kEl) => ({
        time: Number(kEl.attrs.time) || 0,
        azimuth: Number(kEl.attrs.azimuth) || 0,
        elevation: Number(kEl.attrs.elevation) || 0,
        distance: Number(kEl.attrs.distance) || 1,
      }));
      spatial = {
        enabled: spEl.attrs.enabled === 'true',
        mode: (spEl.attrs.mode === 'hoa' || spEl.attrs.mode === 'stereo' ? spEl.attrs.mode : 'binaural'),
        binaural: spEl.attrs.binaural !== 'false',
        azimuth: Number(spEl.attrs.azimuth) || 0,
        elevation: Number(spEl.attrs.elevation) || 0,
        distance: Number(spEl.attrs.distance) || 1,
        spread: Number(spEl.attrs.spread) || 0,
        roomSize: Number(spEl.attrs.roomSize) || 0.2,
        roomPreset: spEl.attrs.roomPreset || 'studio',
        orbitKeyframes,
      };
    }

    tracks.push({
      id,
      name,
      type,
      color: trEl.attrs.color || tokenColor(resolveLaneToken(name || type)),
      volume: Number.isFinite(volume) ? volume : 1,
      pan: Number.isFinite(pan) ? pan : 0,
      muted,
      solo,
      fx: { ...DEFAULT_FX },
      clips,
      ...(pianoRollNotes.length > 0 ? { pianoRollNotes } : {}),
      ...(devices.length > 0 ? { devices } : {}),
      ...(spatial ? { spatial } : {}),
    });
  }

  return {
    version,
    title,
    bpm,
    timeSignature,
    duration,
    tracks,
    markers,
    audioFiles,
  };
}

// ---------- Standard MIDI File Format 1 (.mid) Exporter & Multi-Track Decoder ----------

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
  const s = pitch.trim().toUpperCase();
  if (s.length < 2) return 60;
  let end = 1;
  if (s[1] === '#' || s[1] === 'B') end = 2;
  const semi = NOTE_NAME_TO_MIDI_BASE[s.slice(0, end)];
  const oct = parseInt(s.slice(end), 10);
  if (semi === undefined || !Number.isFinite(oct)) return 60;
  return Math.max(0, Math.min(127, (oct + 1) * 12 + semi));
}

function midiToPitchName(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const pc = clamped % 12;
  const oct = Math.floor(clamped / 12) - 1;
  return `${SHARP_NOTES[pc]}${oct}`;
}

function buildMidiTrackChunk(events: Array<{ tick: number; order?: number; bytes: number[] }>): Uint8Array {
  const sorted = [...events].sort((a, b) => a.tick - b.tick || (a.order ?? 2) - (b.order ?? 2));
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
    { tick: 0, order: 0, bytes: [0xff, 0x51, 0x03, (usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff] },
    { tick: 0, order: 0, bytes: [0xff, 0x58, 0x04, timeSignature[0] & 0xff, denomPow & 0xff, 24, 8] },
  ]);

  const chunks: Uint8Array[] = [tempoTrack];
  const textEnc = new TextEncoder();

  for (const track of tracks) {
    const events: Array<{ tick: number; order?: number; bytes: number[] }> = [];
    const nameBytes = textEnc.encode(track.name || track.id);
    events.push({ tick: 0, order: 0, bytes: [0xff, 0x03, ...writeVlq(nameBytes.length), ...nameBytes] });

    const notes = ((track.pianoRollNotes?.length ? track.pianoRollNotes : track.midiNotes) ?? []) as MpeNote[];
    const voices = track.drumPattern?.length ? track.drumPattern : track.sequencerVoices;
    const code = (track.strudelCode || track.patternCode || '').trim();

    if (notes.length > 0) {
      for (const n of notes) {
        const startTick = Math.max(0, Math.round((n.startTime / 4) * ppq));
        const endTick = Math.max(startTick + 30, Math.round(((n.startTime + n.duration) / 4) * ppq));
        const vel = Math.max(1, Math.min(127, Math.round((n.velocity ?? 0.8) * 127)));
        const midi = Number.isFinite(n.midi) ? n.midi : pitchStringToMidi(n.pitch);
        const ch = (n.channel ?? 0) & 0x0f;

        // Optional MPE expression (pitch bend, CC74 slide, channel pressure) emitted right at onset
        if (n.pitchBend !== undefined && Number.isFinite(n.pitchBend) && Math.abs(n.pitchBend) > 1e-4) {
          const norm = Math.max(-1, Math.min(1, n.pitchBend / 48));
          const bend14 = Math.max(0, Math.min(16383, Math.round((norm + 1) * 8192)));
          events.push({ tick: startTick, order: 1, bytes: [0xe0 | ch, bend14 & 0x7f, (bend14 >> 7) & 0x7f] });
        }
        if (n.slide !== undefined && Number.isFinite(n.slide)) {
          const ccVal = Math.max(0, Math.min(127, Math.round(n.slide * 127)));
          events.push({ tick: startTick, order: 1, bytes: [0xb0 | ch, 74, ccVal] });
        }
        if (n.pressure !== undefined && Number.isFinite(n.pressure) && n.pressure > 0) {
          const pVal = Math.max(0, Math.min(127, Math.round(n.pressure * 127)));
          events.push({ tick: startTick, order: 1, bytes: [0xd0 | ch, pVal] });
        }

        events.push({ tick: startTick, order: 2, bytes: [0x90 | ch, midi & 0x7f, vel] });
        events.push({ tick: endTick, order: 1, bytes: [0x80 | ch, midi & 0x7f, 0] });
      }
    } else if (voices && voices.length > 0) {
      voices.forEach((voice, vIdx) => {
        if (voice.muted) return;
        const resolved = resolveDrumSound(voice.name);
        const note = resolved ? resolved.gmMidi : GM_DRUM_KIT[vIdx % GM_DRUM_KIT.length].gmMidi;
        voice.steps.forEach((active, stepIdx) => {
          if (!active) return;
          const startTick = Math.round((stepIdx / 4) * ppq);
          const vel = Math.max(1, Math.min(127, Math.round((voice.velocity[stepIdx] ?? 0.8) * 127)));
          events.push({ tick: startTick, order: 2, bytes: [0x99, note, vel] });
          events.push({ tick: startTick + Math.round(ppq / 4), order: 1, bytes: [0x89, note, 0] });
        });
      });
    } else if (code) {
      const parsed = parseStrudelPattern(code);
      const barTicks = ppq * (timeSignature[0] || 4);
      parsed.cycles.forEach((cyc, cIdx) => {
        for (const ev of cyc) {
          const startTick = Math.round((cIdx + ev.time) * barTicks);
          const endTick = Math.max(startTick + 30, Math.round((cIdx + ev.time + ev.duration) * barTicks));
          const vel = Math.max(1, Math.min(127, Math.round((ev.gain ?? 0.8) * 127)));
          let midi: number;
          if (ev.type === 'note') {
            midi = pitchStringToMidi(ev.value);
          } else {
            const drum = resolveDrumSound(ev.value);
            midi = ev.gmMidi ?? drum?.gmMidi ?? 36;
          }
          const ch = ev.type === 'sound' ? 9 : 0;
          events.push({ tick: startTick, order: 2, bytes: [0x90 | ch, midi & 0x7f, vel] });
          events.push({ tick: endTick, order: 1, bytes: [0x80 | ch, midi & 0x7f, 0] });
        }
      });
    }

    if (events.length > 1) {
      chunks.push(buildMidiTrackChunk(events));
    }
  }

  const header = new Uint8Array(14);
  const hv = new DataView(header.buffer);
  header.set([0x4d, 0x54, 0x68, 0x64], 0);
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

export function exportMidiBlob(
  tracks: DAWTrack[],
  bpm = 120,
  timeSignature: [number, number] = [4, 4],
): Blob {
  const bytes = encodeMidi(tracks, bpm, timeSignature);
  return new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/midi' });
}

export interface DecodedMidiTrack {
  name: string;
  isDrums: boolean;
  notes: MpeNote[];
}

export interface DecodedMidiProject {
  format: number;
  ticksPerQuarter: number;
  bpm: number;
  timeSignature: [number, number];
  tracks: DecodedMidiTrack[];
}

/**
 * Multi-track SMF0 / SMF1 MIDI decoder preserving track names, tempo, time signature,
 * GM drum channel detection, and MPE per-channel pitch bend / CC74 slide / pressure.
 */
export function decodeMidiProject(input: Uint8Array | ArrayBuffer): DecodedMidiProject {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 14) throw new Error('Invalid MIDI file');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'MThd') {
    throw new Error('Invalid MIDI file');
  }
  const headerLen = dv.getUint32(4, false);
  const format = dv.getUint16(8, false);
  const numTracks = dv.getUint16(10, false);
  const rawDiv = dv.getUint16(12, false);
  const ticksPerQuarter = (rawDiv & 0x8000) === 0 ? Math.max(1, rawDiv) : 480;
  const ticksPer16th = ticksPerQuarter / 4;

  let bpm = 120;
  let timeSignature: [number, number] = [4, 4];
  const tracks: DecodedMidiTrack[] = [];
  const textDec = new TextDecoder();

  let cursor = 8 + headerLen;
  let readTracks = 0;

  while (cursor + 8 <= bytes.byteLength && readTracks < numTracks) {
    const id = String.fromCharCode(bytes[cursor], bytes[cursor + 1], bytes[cursor + 2], bytes[cursor + 3]);
    const len = dv.getUint32(cursor + 4, false);
    const start = cursor + 8;
    const end = Math.min(bytes.byteLength, start + len);
    cursor = end;
    if (id !== 'MTrk') continue;
    readTracks += 1;

    let pos = start;
    let absTick = 0;
    let runningStatus = 0;
    let trackName = `Track ${readTracks}`;
    let drumHits = 0;
    let totalHits = 0;

    const chPitchBend = new Float32Array(16);
    const chSlide = new Float32Array(16).fill(-1);
    const chPressure = new Float32Array(16);
    const active = new Map<
      number,
      Array<{ startTick: number; velocity: number; channel: number; pitchBend?: number; slide?: number; pressure?: number }>
    >();
    const collected: MpeNote[] = [];

    const readVlq = (): number => {
      let v = 0;
      for (let i = 0; i < 4 && pos < end; i++) {
        const b = bytes[pos++];
        v = (v << 7) | (b & 0x7f);
        if ((b & 0x80) === 0) break;
      }
      return v;
    };

    while (pos < end) {
      absTick += readVlq();
      if (pos >= end) break;
      let status = bytes[pos];
      if ((status & 0x80) !== 0) {
        pos++;
        if (status < 0xf0) runningStatus = status;
      } else {
        status = runningStatus;
      }

      if (status === 0xff) {
        if (pos >= end) break;
        const metaType = bytes[pos++];
        const metaLen = readVlq();
        if (metaType === 0x03 && pos + metaLen <= end) {
          trackName = textDec.decode(bytes.subarray(pos, pos + metaLen)).trim() || trackName;
        } else if (metaType === 0x51 && metaLen === 3 && pos + 3 <= end) {
          const us = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
          if (us > 0) bpm = Math.max(20, Math.min(360, Number((60_000_000 / us).toFixed(2))));
        } else if (metaType === 0x58 && metaLen >= 2 && pos + 2 <= end) {
          timeSignature = [bytes[pos], 1 << bytes[pos + 1]];
        }
        pos = Math.min(end, pos + metaLen);
        if (metaType === 0x2f) break;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) {
        const syxLen = readVlq();
        pos = Math.min(end, pos + syxLen);
        continue;
      }

      const type = status & 0xf0;
      const ch = status & 0x0f;
      if (type === 0xc0) {
        pos = Math.min(end, pos + 1);
        continue;
      }
      if (type === 0xd0) {
        if (pos < end) chPressure[ch] = bytes[pos++] / 127;
        continue;
      }
      if (pos + 2 > end) break;
      const d1 = bytes[pos++];
      const d2 = bytes[pos++];

      if (type === 0xb0 && d1 === 74) {
        chSlide[ch] = d2 / 127;
      } else if (type === 0xe0) {
        const bend14 = ((d2 & 0x7f) << 7) | (d1 & 0x7f);
        chPitchBend[ch] = ((bend14 - 8192) / 8192) * 48;
      } else if (type === 0x90 && d2 > 0) {
        totalHits += 1;
        if (ch === 9) drumHits += 1;
        const key = (ch << 8) | (d1 & 0x7f);
        let stack = active.get(key);
        if (!stack) {
          stack = [];
          active.set(key, stack);
        }
        stack.push({
          startTick: absTick,
          velocity: d2 / 127,
          channel: ch,
          ...(Math.abs(chPitchBend[ch]) > 1e-4 ? { pitchBend: chPitchBend[ch] } : {}),
          ...(chSlide[ch] >= 0 ? { slide: chSlide[ch] } : {}),
          ...(chPressure[ch] > 0 ? { pressure: chPressure[ch] } : {}),
        });
      } else if (type === 0x80 || (type === 0x90 && d2 === 0)) {
        const key = (ch << 8) | (d1 & 0x7f);
        const started = active.get(key)?.shift();
        if (started) {
          const midi = d1 & 0x7f;
          collected.push({
            id: `mid-${tracks.length}-${collected.length}-${midi}`,
            pitch: midiToPitchName(midi),
            midi,
            startTime: Number((started.startTick / ticksPer16th).toFixed(4)),
            duration: Math.max(0.0625, Number((Math.max(1, absTick - started.startTick) / ticksPer16th).toFixed(4))),
            velocity: Number(Math.max(0.01, Math.min(1, started.velocity)).toFixed(4)),
            channel: started.channel,
            ...(started.pitchBend !== undefined ? { pitchBend: started.pitchBend } : {}),
            ...(started.slide !== undefined ? { slide: started.slide } : {}),
            ...(started.pressure !== undefined ? { pressure: started.pressure } : {}),
          });
        }
      }
    }

    if (collected.length > 0) {
      collected.sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
      tracks.push({
        name: trackName,
        isDrums: totalHits > 0 && drumHits >= totalHits / 2,
        notes: collected,
      });
    }
  }

  return { format, ticksPerQuarter, bpm, timeSignature, tracks };
}

// ---------- Multi-Measure MusicXML 4.0 (.musicxml) Exporter & Importer ----------

const KEY_TO_FIFTHS: Record<string, number> = {
  'C:major': 0, 'G:major': 1, 'D:major': 2, 'A:major': 3, 'E:major': 4, 'B:major': 5, 'F#:major': 6, 'GB:major': -6,
  'F:major': -1, 'BB:major': -2, 'EB:major': -3, 'AB:major': -4, 'DB:major': -5,
  'A:minor': 0, 'E:minor': 1, 'B:minor': 2, 'F#:minor': 3, 'C#:minor': 4, 'G#:minor': 5, 'D#:minor': 6,
  'D:minor': -1, 'G:minor': -2, 'C:minor': -3, 'F:minor': -4, 'BB:minor': -5, 'EB:minor': -6,
};

function resolveKeySignature(keyScale?: string): { fifths: number; mode: 'major' | 'minor' } {
  if (!keyScale) return { fifths: 0, mode: 'major' };
  const s = keyScale.trim();
  if (!s) return { fifths: 0, mode: 'major' };
  let rootEnd = 1;
  if (s.length > 1 && (s[1] === '#' || s[1] === 'b' || s[1] === 'B')) rootEnd = 2;
  const root = s.slice(0, rootEnd).toUpperCase();
  const rest = s.slice(rootEnd).toLowerCase();
  const mode: 'major' | 'minor' = rest.includes('min') ? 'minor' : 'major';
  const fifths = KEY_TO_FIFTHS[`${root}:${mode}`] ?? 0;
  return { fifths, mode };
}

function decomposeDurationDivs(divs: number): Array<{ divs: number; type: string; dotted: boolean }> {
  const ATOM_TABLE: Array<{ divs: number; type: string; dotted: boolean }> = [
    { divs: 16, type: 'whole', dotted: false },
    { divs: 12, type: 'half', dotted: true },
    { divs: 8, type: 'half', dotted: false },
    { divs: 6, type: 'quarter', dotted: true },
    { divs: 4, type: 'quarter', dotted: false },
    { divs: 3, type: 'eighth', dotted: true },
    { divs: 2, type: 'eighth', dotted: false },
    { divs: 1, type: '16th', dotted: false },
  ];
  let rem = Math.max(1, Math.round(divs));
  const out: Array<{ divs: number; type: string; dotted: boolean }> = [];
  while (rem > 0) {
    const atom = ATOM_TABLE.find((a) => a.divs <= rem) ?? ATOM_TABLE[ATOM_TABLE.length - 1];
    out.push(atom);
    rem -= atom.divs;
  }
  return out;
}

function parsePitchParts(pitch: string, fallbackMidi = 60): { step: string; alter: number; octave: number } {
  const s = (pitch || midiToPitchName(fallbackMidi)).trim().toUpperCase();
  const step = s.length > 0 && s[0] >= 'A' && s[0] <= 'G' ? s[0] : 'C';
  let idx = 1;
  let alter = 0;
  if (idx < s.length && s[idx] === '#') {
    alter = 1;
    idx += 1;
  } else if (idx < s.length && s[idx] === 'B') {
    alter = -1;
    idx += 1;
  }
  const oct = parseInt(s.slice(idx), 10);
  return { step, alter, octave: Number.isFinite(oct) ? oct : 4 };
}

interface MeasureNoteSlice {
  startDiv: number; // relative to measure start [0 .. measureDivs - 1]
  durDiv: number;
  step: string;
  alter: number;
  octave: number;
  tieStart: boolean;
  tieStop: boolean;
}

export function exportMusicXml(
  tracks: DAWTrack[],
  bpm = 120,
  timeSignature: [number, number] = [4, 4],
  title = 'RawChunks Score',
  score?: SongScore | null,
): string {
  const divisions = 4; // 16th-note subdivisions per quarter note
  const beats = Math.max(1, Math.min(16, Math.round(timeSignature[0] || 4)));
  const beatType = Math.max(1, Math.min(16, Math.round(timeSignature[1] || 4)));
  const measureDivs = Math.max(1, Math.round(beats * (4 / beatType) * divisions));
  const keySig = resolveKeySignature(score?.key);

  const noteTracks = tracks.filter(
    (t) => (t.pianoRollNotes && t.pianoRollNotes.length > 0) || (t.midiNotes && t.midiNotes.length > 0),
  );
  const parts =
    noteTracks.length > 0
      ? noteTracks
      : [{ id: 'P1', name: 'Lead', pianoRollNotes: [] } as unknown as DAWTrack];

  // Determine uniform measure count across all parts
  let maxEndDiv = measureDivs;
  for (const part of parts) {
    for (const n of (part.pianoRollNotes?.length ? part.pianoRollNotes : part.midiNotes) ?? []) {
      const sDiv = Math.max(0, Math.round(n.startTime));
      const dDiv = Math.max(1, Math.round(n.duration));
      maxEndDiv = Math.max(maxEndDiv, sDiv + dDiv);
    }
  }
  const totalMeasures = Math.max(1, Math.ceil(maxEndDiv / measureDivs));

  const partListXml = parts
    .map((t, i) => `    <score-part id="P${i + 1}"><part-name>${escapeXml(t.name)}</part-name></score-part>`)
    .join('\n');

  const partBodies = parts
    .map((t, partIdx) => {
      // Split every note across measure barlines with exact tieStart / tieStop flags
      const measures: MeasureNoteSlice[][] = Array.from({ length: totalMeasures }, () => []);
      const sortedNotes = [...((t.pianoRollNotes?.length ? t.pianoRollNotes : t.midiNotes) ?? [])].sort(
        (a, b) => a.startTime - b.startTime || a.midi - b.midi,
      );

      for (const n of sortedNotes) {
        const { step, alter, octave } = parsePitchParts(n.pitch, n.midi);
        let curStart = Math.max(0, Math.round(n.startTime));
        let remDur = Math.max(1, Math.round(n.duration));
        let isContinuation = false;

        while (remDur > 0) {
          const mIdx = Math.floor(curStart / measureDivs);
          if (mIdx >= totalMeasures) break;
          const mRelStart = curStart - mIdx * measureDivs;
          const spaceInMeasure = measureDivs - mRelStart;
          const sliceDur = Math.min(remDur, spaceInMeasure);
          const continuesAcrossBar = remDur > spaceInMeasure;

          // Sub-decompose non-standard durations inside a measure into tied rhythmic atoms
          const atoms = decomposeDurationDivs(sliceDur);
          let atomOffset = mRelStart;
          for (let aIdx = 0; aIdx < atoms.length; aIdx++) {
            const atom = atoms[aIdx];
            measures[mIdx].push({
              startDiv: atomOffset,
              durDiv: atom.divs,
              step,
              alter,
              octave,
              tieStop: isContinuation || aIdx > 0,
              tieStart: continuesAcrossBar || aIdx < atoms.length - 1,
            });
            atomOffset += atom.divs;
          }

          curStart += sliceDur;
          remDur -= sliceDur;
          isContinuation = true;
        }
      }

      const measureXmls = measures.map((slices, mIdx) => {
        slices.sort((a, b) => a.startDiv - b.startDiv || a.octave - b.octave);
        const lines: string[] = [`    <measure number="${mIdx + 1}">`];

        if (mIdx === 0) {
          lines.push(
            `      <attributes>`,
            `        <divisions>${divisions}</divisions>`,
            `        <key><fifths>${keySig.fifths}</fifths><mode>${keySig.mode}</mode></key>`,
            `        <time><beats>${beats}</beats><beat-type>${beatType}</beat-type></time>`,
            `        <clef><sign>G</sign><line>2</line></clef>`,
            `      </attributes>`,
            `      <direction placement="above"><sound tempo="${Math.round(bpm)}"/></direction>`,
          );
        }

        if (slices.length === 0) {
          for (const atom of decomposeDurationDivs(measureDivs)) {
            lines.push(
              `      <note><rest/><duration>${atom.divs}</duration><type>${atom.type}</type>${atom.dotted ? '<dot/>' : ''}</note>`,
            );
          }
        } else {
          let cursor = 0;
          let lastOnset = -1;
          for (const sl of slices) {
            const isChord = sl.startDiv === lastOnset;
            if (!isChord && sl.startDiv > cursor) {
              for (const restAtom of decomposeDurationDivs(sl.startDiv - cursor)) {
                lines.push(
                  `      <note><rest/><duration>${restAtom.divs}</duration><type>${restAtom.type}</type>${restAtom.dotted ? '<dot/>' : ''}</note>`,
                );
              }
              cursor = sl.startDiv;
            }
            const atomSpec = decomposeDurationDivs(sl.durDiv)[0];
            const ties: string[] = [];
            const notations: string[] = [];
            if (sl.tieStop) {
              ties.push(`<tie type="stop"/>`);
              notations.push(`<tied type="stop"/>`);
            }
            if (sl.tieStart) {
              ties.push(`<tie type="start"/>`);
              notations.push(`<tied type="start"/>`);
            }
            lines.push(
              `      <note>`,
              ...(isChord ? [`        <chord/>`] : []),
              `        <pitch><step>${sl.step}</step>${sl.alter !== 0 ? `<alter>${sl.alter}</alter>` : ''}<octave>${sl.octave}</octave></pitch>`,
              `        <duration>${sl.durDiv}</duration>`,
              ...ties.map((tag) => `        ${tag}`),
              `        <type>${atomSpec.type}</type>`,
              ...(atomSpec.dotted ? [`        <dot/>`] : []),
              ...(notations.length > 0 ? [`        <notations>${notations.join('')}</notations>`] : []),
              `      </note>`,
            );
            if (!isChord) {
              lastOnset = sl.startDiv;
              cursor = Math.max(cursor, sl.startDiv + sl.durDiv);
            }
          }
          if (cursor < measureDivs) {
            for (const restAtom of decomposeDurationDivs(measureDivs - cursor)) {
              lines.push(
                `      <note><rest/><duration>${restAtom.divs}</duration><type>${restAtom.type}</type>${restAtom.dotted ? '<dot/>' : ''}</note>`,
              );
            }
          }
        }

        lines.push(`    </measure>`);
        return lines.join('\n');
      });

      return [`  <part id="P${partIdx + 1}">`, ...measureXmls, `  </part>`].join('\n');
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
  title = 'RawChunks Score',
  score?: SongScore | null,
): Blob {
  return new Blob([exportMusicXml(tracks, bpm, timeSignature, title, score)], {
    type: 'application/vnd.recordare.musicxml+xml',
  });
}

export interface ImportedMusicXml {
  title: string;
  bpm: number;
  timeSignature: [number, number];
  parts: Array<{ id: string; name: string; notes: PianoRollNote[] }>;
}

/**
 * Parses a multi-measure MusicXML 4.0 `<score-partwise>` document back into parts & stitched `PianoRollNote[]`.
 */
export function importMusicXml(xml: string): ImportedMusicXml {
  const root = parseXmlDocument(xml);
  if (!root || root.tag !== 'score-partwise') {
    throw new Error('Invalid MusicXML score');
  }

  const workTitle = findChild(findChild(root, 'work'), 'work-title')?.text.trim() || 'Imported Score';
  const partNames = new Map<string, string>();
  const partList = findChild(root, 'part-list');
  for (const sp of findChildren(partList, 'score-part')) {
    const id = sp.attrs.id;
    const name = findChild(sp, 'part-name')?.text.trim() || id;
    if (id) partNames.set(id, name);
  }

  let bpm = 120;
  let timeSignature: [number, number] = [4, 4];
  const parts: Array<{ id: string; name: string; notes: PianoRollNote[] }> = [];

  for (const partEl of findChildren(root, 'part')) {
    const partId = partEl.attrs.id || `P${parts.length + 1}`;
    const partName = partNames.get(partId) || partId;
    let divisions = 4;
    let measureOffsetSteps = 0;
    const notes: PianoRollNote[] = [];
    const openTies = new Map<number, PianoRollNote>();

    for (const measureEl of findChildren(partEl, 'measure')) {
      const attrsEl = findChild(measureEl, 'attributes');
      const divText = findChild(attrsEl, 'divisions')?.text.trim();
      if (divText && Number(divText) > 0) divisions = Number(divText);
      const timeEl = findChild(attrsEl, 'time');
      if (timeEl) {
        const b = Number(findChild(timeEl, 'beats')?.text.trim());
        const bt = Number(findChild(timeEl, 'beat-type')?.text.trim());
        if (b > 0 && bt > 0) timeSignature = [b, bt];
      }
      for (const dirEl of findChildren(measureEl, 'direction')) {
        const soundEl = findChild(dirEl, 'sound');
        const t = Number(soundEl?.attrs.tempo);
        if (Number.isFinite(t) && t > 0) bpm = t;
      }

      const scaleTo16th = 4 / divisions;
      let cursorSteps = measureOffsetSteps;
      let lastNoteStart = measureOffsetSteps;

      for (const noteEl of findChildren(measureEl, 'note')) {
        const durRaw = Number(findChild(noteEl, 'duration')?.text.trim()) || 0;
        const durSteps = durRaw * scaleTo16th;
        const isRest = Boolean(findChild(noteEl, 'rest'));
        const isChord = Boolean(findChild(noteEl, 'chord'));

        if (isRest) {
          cursorSteps += durSteps;
          continue;
        }

        const pitchEl = findChild(noteEl, 'pitch');
        const step = (findChild(pitchEl, 'step')?.text.trim() || 'C').toUpperCase();
        const alter = Number(findChild(pitchEl, 'alter')?.text.trim() || 0);
        const octave = Number(findChild(pitchEl, 'octave')?.text.trim() || 4);
        const acc = alter > 0 ? '#' : alter < 0 ? 'B' : '';
        const pitchStr = `${step}${acc}${octave}`;
        const midi = pitchStringToMidi(pitchStr);

        const tieEls = findChildren(noteEl, 'tie');
        const tieStart = tieEls.some((te) => te.attrs.type === 'start');
        const tieStop = tieEls.some((te) => te.attrs.type === 'stop');

        const onset = isChord ? lastNoteStart : cursorSteps;
        if (!isChord) {
          lastNoteStart = cursorSteps;
          cursorSteps += durSteps;
        }

        if (tieStop && openTies.has(midi)) {
          const prev = openTies.get(midi)!;
          prev.duration = Number((prev.duration + durSteps).toFixed(4));
          if (!tieStart) openTies.delete(midi);
        } else {
          const note: PianoRollNote = {
            id: `mxml-${partId}-${notes.length}`,
            pitch: midiToPitchName(midi),
            midi,
            startTime: Number(onset.toFixed(4)),
            duration: Math.max(0.0625, Number(durSteps.toFixed(4))),
            velocity: 0.85,
          };
          notes.push(note);
          if (tieStart) openTies.set(midi, note);
        }
      }

      const measureSteps = timeSignature[0] * (4 / timeSignature[1]) * 4;
      measureOffsetSteps += measureSteps;
    }

    parts.push({ id: partId, name: partName, notes });
  }

  return { title: workTitle, bpm, timeSignature, parts };
}

// ---------- IAMF v2.0.0 / OAR v1.0 Spatial Scene Builder & Playback Probe ----------

export type IamfProfile = 'Base-Advanced' | 'Advanced-2';
export type IamfCodec = 'lpcm' | 'flac' | 'opus';

export interface IamfOarKeyframe {
  timeSec: number;
  azimuthDeg: number;
  elevationDeg: number;
  distance: number;
  spread: number;
  interpolation: 'INTER_BEZIER' | 'LINEAR' | 'STEP';
  controlPointTime: number;
  controlPointAzimuthDeg?: number;
  controlPointElevationDeg?: number;
}

export interface IamfBedSpec {
  kind: 'stereo' | 'hoa';
  order?: 1 | 2 | 3;
  label: string;
  gainDb: number;
  audioBase64?: string;
}

export interface IamfObjectSpec {
  id: string;
  name: string;
  gainDb: number;
  azimuthDeg: number;
  elevationDeg: number;
  distance: number;
  spread: number;
  keyframes: IamfOarKeyframe[];
  audioBase64?: string;
}

export interface IamfLoudnessSpec {
  integratedLufs: number;
  digitalPeakDbfs: number;
  truePeakDbtp: number;
}

/**
 * Matches `backend/export/iamf.ts` `iamfSceneSchema` 1:1.
 */
export interface IamfExportScene {
  title: string;
  profile: IamfProfile;
  codec: IamfCodec;
  sampleRate: 44100 | 48000 | 96000;
  bitDepth: 16 | 24;
  durationSec?: number;
  bed: IamfBedSpec;
  objects: IamfObjectSpec[];
  loudness?: IamfLoudnessSpec;
}

export interface RenderedSpatialStem {
  wavBytes?: Uint8Array;
  audioBase64?: string;
  channels?: number;
}

export interface BuildIamfSceneOptions {
  codec?: IamfCodec;
  profile?: IamfProfile;
  sampleRate?: 44100 | 48000 | 96000;
  bitDepth?: 16 | 24;
  bedKind?: 'stereo' | 'hoa';
  hoaOrder?: 1 | 2 | 3;
  loudness?: IamfLoudnessSpec | null;
}

export interface IamfPlaybackSupport {
  supported: boolean;
  smooth: boolean;
  powerEfficient: boolean;
  supportedCodecs: IamfCodec[];
  playbackMode: 'native' | 'binaural-fallback';
}

function linearGainToDb(vol: number): number {
  const safe = Math.max(1e-3, Number.isFinite(vol) ? vol : 1);
  return Math.max(-60, Math.min(12, Number((20 * Math.log10(safe)).toFixed(2))));
}

function resolveStemBase64(stem?: RenderedSpatialStem): string | undefined {
  if (!stem) return undefined;
  if (stem.audioBase64 && stem.audioBase64.length > 0) return stem.audioBase64;
  if (stem.wavBytes && stem.wavBytes.byteLength > 0) return bytesToBase64(stem.wavBytes);
  return undefined;
}

function extractTrackOrbitKeyframes(track: DAWTrack, spread: number): IamfOarKeyframe[] {
  // 1. Prefer canonical track.spatial.orbitKeyframes
  if (track.spatial?.orbitKeyframes?.length) {
    return track.spatial.orbitKeyframes
      .filter((k) => Number.isFinite(k.time) && k.time >= 0)
      .sort((a, b) => a.time - b.time)
      .slice(0, 512)
      .map((k) => ({
        timeSec: Math.min(600, Math.max(0, k.time)),
        azimuthDeg: Math.max(-180, Math.min(180, k.azimuth)),
        elevationDeg: Math.max(-90, Math.min(90, k.elevation)),
        distance: Math.max(0.2, Math.min(10, k.distance)),
        spread: Math.max(0, Math.min(1, spread)),
        interpolation: 'INTER_BEZIER' as const,
        controlPointTime: 0.5,
      }));
  }

  // 2. Fall back to `"ORB1"` chunk inside mounted `Orbit` (`space.rawchunks.space`) plugin state
  const orbitDev = track.devices?.find(
    (d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.space' && d.stateBase64,
  );
  if (orbitDev?.stateBase64) {
    try {
      const decoded = decodeRcstState(base64ToBytes(orbitDev.stateBase64));
      const orbChunk = decoded?.chunks.find((c) => c.tag === RCST_CHUNKS.ORB1);
      const kfs = orbChunk ? decodeOrb1Chunk(orbChunk.payload) : null;
      if (kfs && kfs.length > 0) {
        return kfs.map((k) => ({
          timeSec: Math.min(600, Math.max(0, k.timeSec)),
          azimuthDeg: Math.max(-180, Math.min(180, k.azimuthDeg)),
          elevationDeg: Math.max(-90, Math.min(90, k.elevationDeg)),
          distance: Math.max(0.2, Math.min(10, k.distance)),
          spread: Math.max(0, Math.min(1, spread)),
          interpolation: 'INTER_BEZIER' as const,
          controlPointTime: 0.5,
        }));
      }
    } catch (err) {
      console.warn('[interchange] invalid spatial orbit plugin state chunk:', err);
    }
  }

  return [];
}

/**
 * Builds a schema-exact IAMF v2.0.0 / OAR v1.0 spatial scene payload matching `backend/export/iamf.ts`
 * (`iamfSceneSchema`), supporting stereo & 1st–3rd order ACN/SN3D HOA beds, discrete 3D objects
 * with `INTER_BEZIER` keyframes, automatic `Base-Advanced` (<=18ch) / `Advanced-2` (<=28ch) selection,
 * and `lpcm` / `flac` / `opus` codecs.
 */
export function buildIamfExportScene(
  state: {
    title?: string;
    duration?: number;
    tracks: readonly DAWTrack[];
  },
  renderedStems: Record<string, RenderedSpatialStem> = {},
  options: BuildIamfSceneOptions = {},
): IamfExportScene {
  const codec: IamfCodec = options.codec ?? 'flac';
  // Backend iamfSceneSchema enforces 48000 Hz for Opus
  const sampleRate: 44100 | 48000 | 96000 = codec === 'opus' ? 48000 : (options.sampleRate ?? 48000);
  const bitDepth: 16 | 24 = options.bitDepth ?? 24;

  const hasHoaTrack = state.tracks.some((t) => t.spatial?.enabled && t.spatial.mode === 'hoa');
  const bedKind: 'stereo' | 'hoa' = options.bedKind ?? (hasHoaTrack ? 'hoa' : 'stereo');
  const hoaOrder: 1 | 2 | 3 | undefined = bedKind === 'hoa' ? (options.hoaOrder ?? 3) : undefined;
  const bedChannels = bedKind === 'hoa' ? (hoaOrder! + 1) * (hoaOrder! + 1) : 2;
  const masterTrack = state.tracks.find((t) => t.id === 'master');
  const bedAudioBase64 = resolveStemBase64(renderedStems.bed ?? renderedStems.master);

  const bed: IamfBedSpec = {
    kind: bedKind,
    ...(hoaOrder !== undefined ? { order: hoaOrder } : {}),
    label: bedKind === 'hoa' ? `HOA Order ${hoaOrder} Bed` : 'Stereo Bed',
    gainDb: linearGainToDb(masterTrack?.volume ?? 1),
    ...(bedAudioBase64 ? { audioBase64: bedAudioBase64 } : {}),
  };

  const maxTotalCh = options.profile === 'Base-Advanced' ? 18 : 28;
  const maxObjects = Math.max(0, Math.min(26, maxTotalCh - bedChannels));
  const objects: IamfObjectSpec[] = [];
  const seenIds = new Set<string>();

  for (const track of state.tracks) {
    if (objects.length >= maxObjects) break;
    if (track.id === 'master' || track.muted) continue;

    const orbitDev = track.devices?.find(
      (d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.space' && d.enabled && !d.bypassed,
    );
    const hasSpatialObject = Boolean(
      (track.spatial?.enabled && track.spatial.mode !== 'stereo') || orbitDev,
    );
    if (!hasSpatialObject) continue;

    const rawId = sanitizeZipEntryName(track.id, `obj-${objects.length + 1}`).slice(0, 64);
    const id = seenIds.has(rawId) ? `${rawId.slice(0, 58)}-${objects.length + 1}` : rawId;
    seenIds.add(id);

    const azimuthDeg = Math.max(
      -180,
      Math.min(
        180,
        track.spatial?.enabled
          ? track.spatial.azimuth
          : Number(orbitDev?.params?.['0'] ?? 0),
      ),
    );
    const elevationDeg = Math.max(
      -90,
      Math.min(
        90,
        track.spatial?.enabled
          ? track.spatial.elevation
          : Number(orbitDev?.params?.['1'] ?? 0),
      ),
    );
    const distance = Math.max(
      0.2,
      Math.min(
        10,
        track.spatial?.enabled
          ? track.spatial.distance
          : Number(orbitDev?.params?.['2'] ?? 1),
      ),
    );
    const spread = Math.max(
      0,
      Math.min(
        1,
        track.spatial?.enabled
          ? track.spatial.spread
          : Number(orbitDev?.params?.['3'] ?? 0),
      ),
    );

    const keyframes = extractTrackOrbitKeyframes(track, spread);
    const audioBase64 = resolveStemBase64(renderedStems[track.id]);

    objects.push({
      id,
      name: (track.name || id).slice(0, 64),
      gainDb: linearGainToDb(track.volume ?? 1),
      azimuthDeg,
      elevationDeg,
      distance,
      spread,
      keyframes,
      ...(audioBase64 ? { audioBase64 } : {}),
    });
  }

  const totalChannels = bedChannels + objects.length;
  const profile: IamfProfile =
    options.profile ?? (totalChannels <= 18 ? 'Base-Advanced' : 'Advanced-2');

  const safeDuration =
    state.duration && Number.isFinite(state.duration) && state.duration > 0
      ? Math.min(600, state.duration)
      : undefined;

  return {
    title: (state.title || 'Spatial Mix').slice(0, 128),
    profile,
    codec,
    sampleRate,
    bitDepth,
    ...(safeDuration !== undefined ? { durationSec: safeDuration } : {}),
    bed,
    objects,
    ...(options.loudness ? { loudness: options.loudness } : {}),
  };
}

const IAMF_MIME_PROBES: ReadonlyArray<{ codec: IamfCodec; contentType: string }> = [
  { codec: 'opus', contentType: 'audio/mp4; codecs="iamf.001.001.Opus"' },
  { codec: 'flac', contentType: 'audio/mp4; codecs="iamf.001.001.fLaC"' },
  { codec: 'lpcm', contentType: 'audio/mp4; codecs="iamf.001.001.ipcm"' },
];

/**
 * Probes native browser IAMF v2.0.0 decoding capability via `navigator.mediaCapabilities.decodingInfo()`.
 * Cleanly gates native playback vs. client real-time binaural renderer fallback.
 */
export async function probeIamfPlaybackSupport(): Promise<IamfPlaybackSupport> {
  const mc =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { mediaCapabilities?: MediaCapabilities }).mediaCapabilities
      : undefined;

  if (!mc || typeof mc.decodingInfo !== 'function') {
    return {
      supported: false,
      smooth: false,
      powerEfficient: false,
      supportedCodecs: [],
      playbackMode: 'binaural-fallback',
    };
  }

  const supportedCodecs: IamfCodec[] = [];
  let anySmooth = false;
  let anyPowerEfficient = false;

  for (const probe of IAMF_MIME_PROBES) {
    try {
      const info = await mc.decodingInfo({
        type: 'file',
        audio: {
          contentType: probe.contentType,
          channels: '2',
          samplerate: 48000,
          spatialRendering: true,
        } as AudioConfiguration,
      });
      if (info?.supported) {
        supportedCodecs.push(probe.codec);
        if (info.smooth) anySmooth = true;
        if (info.powerEfficient) anyPowerEfficient = true;
      }
    } catch (err) {
      void err;
      // Browser rejected IAMF codec string -> treat as unsupported
    }
  }

  const supported = supportedCodecs.length > 0;
  return {
    supported,
    smooth: anySmooth,
    powerEfficient: anyPowerEfficient,
    supportedCodecs,
    playbackMode: supported ? 'native' : 'binaural-fallback',
  };
}

export interface ProExportOptions {
  format: 'wav16' | 'wav24' | 'wav32f' | 'flac16' | 'flac24' | 'mp3-192' | 'mp3-320' | 'adm-bwf';
  ditherBits?: 0 | 16 | 24;
  ditherShape?: 'tpdf' | 'shaped' | 'none';
  maxTailSec?: number;
}

export function proExportFormatToCode(format: ProExportOptions['format']): 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 {
  switch (format) {
    case 'wav16':
      return 0;
    case 'wav24':
      return 1;
    case 'wav32f':
      return 2;
    case 'flac16':
      return 3;
    case 'flac24':
      return 4;
    case 'mp3-192':
      return 5;
    case 'mp3-320':
      return 6;
    case 'adm-bwf':
      return 7;
  }
}

export interface AdmBwfKeyframe {
  rtimeSec: number;
  durationSec: number;
  azimuth: number;
  elevation: number;
  distance: number;
  gain?: number;
}

export interface AdmBwfObjectTrack {
  name: string;
  pcm: Float32Array;
  isBed?: boolean;
  azimuth?: number;
  elevation?: number;
  distance?: number;
  gain?: number;
  keyframes?: AdmBwfKeyframe[];
}

export interface AdmBwfExportOptions {
  title?: string;
  bpm?: number;
  originationDate?: string;
  ditherShape?: DitherShape;
  objects?: AdmBwfObjectTrack[];
  customAxml?: string | Uint8Array;
}

export interface RenderAdmBwfParams {
  tracks: readonly DAWTrack[];
  targetIds: string[];
  startSec: number;
  endSec: number;
  sampleRate?: number;
  title?: string;
  bpm?: number;
  originationDate?: string;
  ditherShape?: DitherShape;
  maxTailSec?: number;
  normMode?: 'none' | 'peak' | 'lufs14';
  targetLufs?: number;
  ceilingDbTp?: number;
  automationLanes?: readonly AutomationLane[];
  renderTrackPcm?: (
    trackIds: string[],
    endSec: number,
    startSec: number,
    opts?: { sampleRate?: number; maxTailSec?: number; allowSilence?: boolean; bypassSpatial?: boolean },
  ) => Promise<{ channels: Float32Array[]; sampleRate: number }>;
}

function getTodayIsoDateUtc(): string {
  const now = new Date();
  const y = String(now.getUTCFullYear()).padStart(4, '0');
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Encodes stereo bed + optional discrete 3D object Float32 PCM buffers and spatial keyframes
 * into a standards-compliant ITU-R BS.2076 RF64 ADM BWF file (`RF64` + `ds64` + `bext` +
 * `fmt ` + `data` + `chna` + `axml` + `iXML`) off the main thread.
 */
export async function encodeAdmBwfOffThread(
  left: Float32Array,
  right: Float32Array,
  sampleRate = 48000,
  optionsOrAxml?: AdmBwfExportOptions | string | Uint8Array,
): Promise<Uint8Array> {
  const lCopy = left.slice();
  const rCopy = right.slice();
  const transfers: Transferable[] = [lCopy.buffer, rCopy.buffer];

  let customAxmlInput: string | Uint8Array | undefined;
  let title: string | undefined;
  let bpm: number | undefined;
  let originationDate: string | undefined;
  let ditherShape: DitherShape | undefined;
  let workerObjects: WorkerAdmBwfObject[] | undefined;

  if (typeof optionsOrAxml === 'string' || optionsOrAxml instanceof Uint8Array) {
    customAxmlInput = optionsOrAxml;
  } else if (optionsOrAxml && typeof optionsOrAxml === 'object') {
    customAxmlInput = optionsOrAxml.customAxml;
    title = optionsOrAxml.title;
    bpm = optionsOrAxml.bpm;
    originationDate = optionsOrAxml.originationDate;
    ditherShape = optionsOrAxml.ditherShape;
    if (Array.isArray(optionsOrAxml.objects) && optionsOrAxml.objects.length > 0) {
      workerObjects = optionsOrAxml.objects.map((obj) => {
        const pcmCopy = obj.pcm.slice();
        transfers.push(pcmCopy.buffer);
        return {
          name: obj.name,
          pcm: pcmCopy,
          ...(obj.isBed !== undefined ? { isBed: obj.isBed } : {}),
          ...(obj.azimuth !== undefined ? { azimuth: obj.azimuth } : {}),
          ...(obj.elevation !== undefined ? { elevation: obj.elevation } : {}),
          ...(obj.distance !== undefined ? { distance: obj.distance } : {}),
          ...(obj.gain !== undefined ? { gain: obj.gain } : {}),
          ...(obj.keyframes && obj.keyframes.length > 0 ? { keyframes: obj.keyframes } : {}),
        };
      });
    }
  }

  const axmlBytes =
    typeof customAxmlInput === 'string' && customAxmlInput.length > 0
      ? new TextEncoder().encode(customAxmlInput)
      : customAxmlInput instanceof Uint8Array && customAxmlInput.byteLength > 0
        ? customAxmlInput.slice()
        : undefined;
  if (axmlBytes) transfers.push(axmlBytes.buffer);

  const res = await callBounceWorker<
    Extract<BounceWorkerResponse, { ok: true; kind: 'encodeAdmBwf' }>
  >(
    {
      kind: 'encodeAdmBwf',
      left: lCopy,
      right: rCopy,
      sampleRate: Math.max(8000, Math.round(sampleRate)),
      ...(title ? { title } : {}),
      ...(bpm !== undefined ? { bpm } : {}),
      originationDate: originationDate ?? getTodayIsoDateUtc(),
      ...(ditherShape ? { ditherShape } : {}),
      ...(workerObjects ? { objects: workerObjects } : {}),
      ...(axmlBytes ? { customAxml: axmlBytes } : {}),
    },
    transfers,
  );
  return res.bytes;
}

function evalAutomationLaneAt(lane: AutomationLane, timeSec: number): number | null {
  const pts = lane.points;
  if (!pts || pts.length === 0) return null;
  const trim = lane.trimOffset || 0;
  if (timeSec <= pts[0].time) return pts[0].value + trim;
  const last = pts[pts.length - 1];
  if (timeSec >= last.time) return last.value + trim;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (timeSec >= a.time && timeSec <= b.time) {
      const span = Math.max(1e-6, b.time - a.time);
      const u = (timeSec - a.time) / span;
      return a.value + (b.value - a.value) * u + trim;
    }
  }
  return last.value + trim;
}

function buildAdmTrackKeyframes(
  track: DAWTrack,
  startSec: number,
  durationSec: number,
  baseAzimuth: number,
  baseElevation: number,
  baseDistance: number,
  baseGain: number,
  automationLanes: readonly AutomationLane[] | undefined,
): AdmBwfKeyframe[] {
  const orbitFrames = extractTrackOrbitKeyframes(track, track.spatial?.spread ?? 0);
  if (orbitFrames.length > 0) {
    const sorted = orbitFrames
      .map((kf) => ({
        t: Math.max(0, Math.min(durationSec, kf.timeSec - startSec)),
        azimuth: kf.azimuthDeg,
        elevation: kf.elevationDeg,
        distance: kf.distance,
      }))
      .sort((a, b) => a.t - b.t);
    const out: AdmBwfKeyframe[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const cur = sorted[i];
      const nextT = i + 1 < sorted.length ? sorted[i + 1].t : durationSec;
      out.push({
        rtimeSec: cur.t,
        durationSec: Math.max(0.01, nextT - cur.t),
        azimuth: cur.azimuth,
        elevation: cur.elevation,
        distance: cur.distance,
        gain: baseGain,
      });
    }
    return out;
  }

  const trackLanes = (automationLanes ?? []).filter((l) => l.trackId === track.id && l.points.length > 0);
  const findSpatialLane = (axis: 'azimuth' | 'elevation' | 'distance') =>
    trackLanes.find((l) => {
      const lower = (l.paramKey ?? l.param).toLowerCase();
      return lower === axis || lower.endsWith(`:${axis}`) || lower.endsWith(`.${axis}`);
    });
  const azLane = findSpatialLane('azimuth');
  const elLane = findSpatialLane('elevation');
  const distLane = findSpatialLane('distance');

  if (azLane || elLane || distLane) {
    const timeSet = new Set<number>([0]);
    for (const lane of [azLane, elLane, distLane]) {
      if (!lane) continue;
      for (const pt of lane.points) {
        const rel = pt.time - startSec;
        if (rel >= 0 && rel <= durationSec) timeSet.add(rel);
      }
    }
    const times = Array.from(timeSet).sort((a, b) => a - b);
    return times.map((t, i) => {
      const absT = startSec + t;
      const nextT = i + 1 < times.length ? times[i + 1] : durationSec;
      const azRaw = azLane ? evalAutomationLaneAt(azLane, absT) : null;
      const elRaw = elLane ? evalAutomationLaneAt(elLane, absT) : null;
      const distRaw = distLane ? evalAutomationLaneAt(distLane, absT) : null;
      return {
        rtimeSec: t,
        durationSec: Math.max(0.01, nextT - t),
        azimuth: azRaw !== null ? Math.max(-180, Math.min(180, -180 + azRaw * 360)) : baseAzimuth,
        elevation: elRaw !== null ? Math.max(-90, Math.min(90, -90 + elRaw * 180)) : baseElevation,
        distance: distRaw !== null ? Math.max(0.1, Math.min(10, 0.2 + distRaw * 4.8)) : baseDistance,
        gain: baseGain,
      };
    });
  }

  return [
    {
      rtimeSec: 0,
      durationSec: Math.max(0.01, durationSec),
      azimuth: baseAzimuth,
      elevation: baseElevation,
      distance: baseDistance,
      gain: baseGain,
    },
  ];
}

function fitMonoPcm(channels: readonly Float32Array[], targetFrames: number, gainScalar: number): Float32Array {
  const out = new Float32Array(targetFrames);
  const srcL = channels[0];
  const srcR = channels[1] ?? srcL;
  if (!srcL) return out;
  const n = Math.min(targetFrames, srcL.length, srcR ? srcR.length : srcL.length);
  for (let i = 0; i < n; i++) {
    out[i] = 0.5 * (srcL[i] + srcR[i]) * gainScalar;
  }
  return out;
}

/**
 * Renders and encodes a full multi-channel ITU-R BS.2076 RF64 ADM BWF master containing:
 * - Channels 1-2: Stereo Bed (master / non-object bed stems)
 * - Channels 3..N: Discrete isolated mono 3D objects for every active spatial (or multi-track) lane,
 *   complete with orbit keyframes, ORB1 state, and spatial automation lanes.
 */
export async function renderAdmBwfOffThread(params: RenderAdmBwfParams): Promise<Uint8Array> {
  const { dawEngine, normalizeBounceAudio } = await import('./engine');
  const renderFn =
    params.renderTrackPcm ??
    ((
      ids: string[],
      endSec: number,
      startSec: number,
      opts?: { sampleRate?: number; maxTailSec?: number; allowSilence?: boolean; bypassSpatial?: boolean },
    ) =>
      dawEngine.renderPcm(ids, endSec, startSec, {
        sampleRate: opts?.sampleRate ?? params.sampleRate,
        maxTailSec: opts?.maxTailSec ?? params.maxTailSec,
        allowSilence: opts?.allowSilence ?? true,
        ...(opts?.bypassSpatial ? { bypassSpatial: true } : {}),
      }));

  const targetSet = new Set(params.targetIds);
  const candidateTracks = params.tracks.filter((t) => {
    if (t.id === 'master' || t.muted || t.mixer?.muted || t.mounted === false) return false;
    return targetSet.size === 0 || targetSet.has('master') || targetSet.has(t.id);
  });

  const isExplicitSpatialObject = (t: DAWTrack): boolean => {
    if (t.spatial?.enabled && t.spatial.mode !== 'stereo') return true;
    const hasSpacePlugin = (t.devices ?? []).some(
      (d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.space' && d.enabled && !d.bypassed,
    );
    if (hasSpacePlugin) return true;
    if (Array.isArray(t.spatial?.orbitKeyframes) && t.spatial.orbitKeyframes.length > 0) return true;
    return Boolean(
      (params.automationLanes ?? []).some((l) => {
        if (l.trackId !== t.id || l.points.length === 0) return false;
        const lower = (l.paramKey ?? l.param).toLowerCase();
        return lower.includes('azimuth') || lower.includes('elevation') || lower.includes('distance');
      }),
    );
  };

  const explicitSpatialTracks = candidateTracks.filter(isExplicitSpatialObject);
  // Strictly partition bed vs discrete 3D objects: when no explicit spatial tracks exist,
  // render a stereo bed-only ADM BWF (`objectTracks = []`) so NO track is ever double-counted (+6 dB)!
  const objectTracks = explicitSpatialTracks.slice(0, 26);
  const objectTrackIdSet = new Set(objectTracks.map((t) => t.id));
  const hasSeparatedStems = candidateTracks.some(
    (t) => t.type === 'stem' || Boolean(t.stemType),
  );
  const excludeMasterFromBed = hasSeparatedStems;
  const bedTrackIds = params.targetIds.filter(
    (id) => !objectTrackIdSet.has(id) && !(excludeMasterFromBed && id === 'master'),
  );

  let bedL: Float32Array;
  let bedR: Float32Array;
  let sr = params.sampleRate ?? 48000;
  let normGainScalar = 1.0;

  if (bedTrackIds.length > 0) {
    const bedRendered = await renderFn(bedTrackIds, params.endSec, params.startSec, {
      sampleRate: sr,
      maxTailSec: params.maxTailSec,
      allowSilence: true,
    });
    sr = bedRendered.sampleRate || sr;
    const hasExplicitTarget = typeof params.targetLufs === 'number' && Number.isFinite(params.targetLufs);
    if ((params.normMode && params.normMode !== 'none') || hasExplicitTarget) {
      const mode = params.normMode && params.normMode !== 'none' ? params.normMode : 'lufs14';
      const normalized = await normalizeBounceAudio(bedRendered.channels, sr, mode, {
        ...(hasExplicitTarget ? { targetLufs: params.targetLufs } : {}),
        ...(typeof params.ceilingDbTp === 'number' && Number.isFinite(params.ceilingDbTp)
          ? { ceilingDbTp: params.ceilingDbTp }
          : {}),
      });
      bedL = normalized.channels[0] ?? new Float32Array(0);
      bedR = normalized.channels[1] ?? bedL;
      normGainScalar = Math.pow(10, normalized.gainDb / 20);
    } else {
      bedL = bedRendered.channels[0] ?? new Float32Array(0);
      bedR = bedRendered.channels[1] ?? bedL;
    }
  } else {
    const fallbackFrames = Math.max(1, Math.round(Math.max(0.01, params.endSec - params.startSec) * sr));
    bedL = new Float32Array(fallbackFrames);
    bedR = new Float32Array(fallbackFrames);
  }

  const targetFrames = Math.max(1, Math.min(bedL.length, bedR.length));
  const renderedDurationSec = targetFrames / sr;

  const objects: AdmBwfObjectTrack[] = [];
  for (const track of objectTracks) {
    const objRendered = await renderFn([track.id], params.endSec, params.startSec, {
      sampleRate: sr,
      maxTailSec: params.maxTailSec,
      allowSilence: true,
      bypassSpatial: true,
    });
    const monoPcm = fitMonoPcm(objRendered.channels, targetFrames, normGainScalar);
    const orbitDev = (track.devices ?? []).find(
      (d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.space' && d.enabled && !d.bypassed,
    );
    const panVal = Math.max(-1, Math.min(1, track.mixer?.pan ?? track.pan ?? 0));
    const azimuth = track.spatial?.enabled
      ? track.spatial.azimuth
      : orbitDev
        ? Number(orbitDev.params?.['0'] ?? 0)
        : -panVal * 30;
    const elevation = track.spatial?.enabled
      ? track.spatial.elevation
      : orbitDev
        ? Number(orbitDev.params?.['1'] ?? 0)
        : 0;
    const distance = track.spatial?.enabled
      ? track.spatial.distance
      : orbitDev
        ? Number(orbitDev.params?.['2'] ?? 1)
        : 1.0;
    // Track fader volume is already baked into `monoPcm` by `renderFn([track.id])`;
    // keep ADM block gain at unity (1.0) so downstream renderers never double-apply volume.
    const gain = 1.0;
    const keyframes = buildAdmTrackKeyframes(
      track,
      params.startSec,
      renderedDurationSec,
      azimuth,
      elevation,
      distance,
      gain,
      params.automationLanes,
    );
    objects.push({
      name: (track.name || track.id).slice(0, 64),
      pcm: monoPcm,
      isBed: false,
      azimuth,
      elevation,
      distance,
      gain,
      keyframes,
    });
  }

  return encodeAdmBwfOffThread(bedL.subarray(0, targetFrames), bedR.subarray(0, targetFrames), sr, {
    title: params.title,
    bpm: params.bpm,
    originationDate: params.originationDate ?? getTodayIsoDateUtc(),
    ditherShape: params.ditherShape,
    objects,
  });
}
