/**
 * Studio Plugin Host (`wclap.ts`)
 * - Loads real compiled `.wasm` / `.wclap` CLAP 1.2.11 C-ABI binaries from `@rawchunks/dsp` (13 built-in studio plugins) or local drops
 * - Verifies 64-hex BLAKE3 digests fail-closed via `@rawchunks/dsp` `blake3_hash` before instantiating built-in plugins & HRIR datasets
 * - Caches verified `hrir.bin` in OPFS (`opfsStore`) and feeds `space.wasm` via its real `load_hrir` protocol (zero analytic fallback)
 * - Introspects descriptors, `clap.params`, `clap.latency`, `clap.tail`, `clap.audio-ports` (sidechain port 1), `clap.note-ports`, `clap.state`, and core CLAP 1.2 `clap_process_t.transport`
 * - Encodes/decodes `"RCST"` tagged binary chunks up to 16 MiB (`NAM2`, `CAB1`, `REF1`, `ORB1`, `DFN3`)
 * - Streams live read-only telemetry (`tuner.strobe`/Hz/cents/confidence, `deess` GR, `phase` correlation/locked delay, `align` shift, `sculptor` 32 ERB bands, `vocoder` 24 band envelopes) to `OffscreenCanvas` (`plugins.ts`) and opt-in sandboxed `clap.webview` iframes
 */

import {
  AMP_ASSET_URL,
  DENOISE_ASSET_URL,
  HRIR_URL,
  SHELF_URL,
  WASM_URL,
  blake3DigestSync,
  bytesToHex,
  instantiateEngine,
  resolvePluginUrl,
  type WasmExports,
} from '@rawchunks/dsp';
import { dspHost } from './host';
import { isAllowedWebviewUrl } from './plugins';
import { readThemePalette } from './theme';
import { opfsStore } from './worker/pool';
import {
  AMP_PLUGIN_ID,
  DENOISE_PLUGIN_ID,
  MTRANS_PLUGIN_ID,
  ORBIT_PLUGIN_ID,
  SCULPTOR_PLUGIN_ID,
  SYNTH_PLUGIN_ID,
  VOCODER_PLUGIN_ID,
  type AuxReturns,
  type DAWTrack,
  type Device,
} from './types';
export { dspHost };

// CLAP 1.2.11 C-ABI constants
const CLAP_EVENT_PARAM_VALUE = 5;
const CLAP_MAX_STATE_BYTES = 16 * 1024 * 1024; // 16 MiB cap matching abi/src/lib.rs

export const CLAP_NOTE_EXPRESSION_TUNING = 2;
export const CLAP_NOTE_EXPRESSION_BRIGHTNESS = 5;
export const CLAP_NOTE_EXPRESSION_PRESSURE = 6;

const CLAP_NOTE_DIALECT_CLAP = 1 << 0;
const CLAP_NOTE_DIALECT_MIDI = 1 << 1;
const CLAP_NOTE_DIALECT_MIDI_MPE = 1 << 2;

const CLAP_PARAM_IS_STEPPED = 1 << 0;
const CLAP_PARAM_IS_READONLY = 1 << 3;
const CLAP_PARAM_IS_AUTOMATABLE = 1 << 5;

export const RCST_CHUNKS = {
  NAM2: 'NAM2',
  CAB1: 'CAB1',
  REF1: 'REF1',
  ORB1: 'ORB1',
  DFN3: 'DFN3',
} as const;
export type RcstChunkTag = (typeof RCST_CHUNKS)[keyof typeof RCST_CHUNKS] | (string & {});

export interface RcstChunk {
  tag: string;
  payload: Uint8Array;
}

export interface DecodedRcstState {
  params: Record<string, number>;
  chunks: RcstChunk[];
}

export interface OrbitTrajectoryKeyframe {
  timeSec: number;
  azimuthDeg: number;
  elevationDeg: number;
  distance: number;
}

export type PluginUiKind =
  | 'amp'
  | 'denoise'
  | 'sculptor'
  | 'deess'
  | 'align'
  | 'phase'
  | 'tuner'
  | 'space'
  | 'synth'
  | 'mtrans'
  | 'vocoder'
  | 'split'
  | 'formant'
  | 'generic';

export interface PluginParamSpec {
  id: number;
  key?: string;
  name: string;
  min: number;
  max: number;
  default?: number;
  defaultValue?: number;
  step?: number;
  unit?: string;
  flags?: number;
  readonly?: boolean;
  stepped?: boolean;
  labels?: string[];
}

export interface ClapNotePortInfo {
  id: number;
  name: string;
  supportedDialects: number;
  preferredDialect: number;
  supportsClap: boolean;
  supportsMidi: boolean;
  supportsMpe: boolean;
}

export interface ClapNotePortsMeta {
  inputs: ClapNotePortInfo[];
  outputs: ClapNotePortInfo[];
}

export interface ClapCapabilities {
  clapVersion: [number, number, number];
  params: boolean;
  latency: boolean;
  tail?: boolean;
  audioPorts: boolean;
  sidechain?: boolean;
  audioInputPorts?: number;
  audioOutputPorts?: number;
  notePorts: boolean;
  state: boolean;
  transport: boolean;
  isInstrument: boolean;
  webview?: boolean;
}

export interface WclapBridgeCompatibility {
  compatible: boolean;
  hasClapEntry: boolean;
  hasMemory: boolean;
  hasFunctionTable: boolean;
  hasAllocator: boolean;
  hasCabiRealloc: boolean;
}

export interface WclapProbeResult {
  id: string;
  name: string;
  vendor: string;
  description: string;
  features: string[];
  params: PluginParamSpec[];
  latencySamples: number;
  tailSamples: number;
  sidechain: boolean;
  audioInputPorts: number;
  audioOutputPorts: number;
  hasCabiRealloc: boolean;
  hasLoadHrir: boolean;
  hasLoadWeights: boolean;
  wclapBridgeCompat: WclapBridgeCompatibility;
  capabilities: ClapCapabilities;
  notePorts: ClapNotePortsMeta;
  webviewUri?: string;
  webviewHtml?: string;
}

export interface PluginTelemetrySnapshot {
  inPeak: number;
  outPeak: number;
  grDb: number;
  bypassed: boolean;
  cpuPct?: number;
  params?: Record<string, number>;
  detectedHz?: number;
  cents?: number;
  confidence?: number;
  strobe?: number;
  erbDelta?: number[];
  vocoderBands?: number[];
}

export interface PluginManifest {
  id: string;
  name: string;
  vendor: string;
  license: string;
  category: string;
  format: 'wclap';
  summary: string;
  moduleWasmUrl?: string;
  wasmBytes?: ArrayBuffer;
  latencySamples?: number;
  tailSamples?: number;
  blake3?: string;
  sidechain?: boolean;
  hasSidechain?: boolean;
  isBuiltin?: boolean;
  uiMode?: 'offscreen-canvas' | 'webview';
  uiKind?: PluginUiKind;
  uiUrl?: string;
  webviewHtml?: string;
  params: PluginParamSpec[];
  capabilities?: ClapCapabilities;
  notePorts?: ClapNotePortsMeta;
}

export interface PluginInstance {
  instanceId: string;
  trackId: string;
  slotId: string;
  manifest: PluginManifest;
  params: Map<string, number>;
  latencySamples: number;
  tailSamples: number;
  sidechain: boolean;
  blake3?: string;
  capabilities: ClapCapabilities;
  notePorts: ClapNotePortsMeta;
  stateBase64?: string;
  telemetry?: PluginTelemetrySnapshot;
  ready: boolean;
}

export interface ClapNoteEventPayload {
  type: 'noteOn' | 'noteOff' | 'noteChoke' | 'noteExpression';
  key: number;
  velocity?: number;
  channel?: number;
  noteId?: number;
  portIndex?: number;
  expressionId?: number;
  value?: number;
}

interface ExtendedDspHostBridge {
  attachExternalPlugin(
    trackId: string,
    deviceId: string,
    opts: {
      pluginId?: string;
      format?: 'wclap';
      wasmBytes?: ArrayBuffer;
      wasmModule?: WebAssembly.Module;
      hrirBytes?: Uint8Array;
      weightsBytes?: Uint8Array;
      index?: number;
      params?: Record<string, number>;
      stateBase64?: string;
      notePorts?: ClapNotePortsMeta;
      capabilities?: ClapCapabilities;
    },
  ): Promise<{
    pluginId: string;
    name?: string;
    vendor?: string;
    latencySamples?: number;
    tailSamples?: number;
    hasSidechain?: boolean;
    hrirLoaded?: boolean;
    weightsLoaded?: boolean;
    pdcSamples?: number;
    params?: Array<{
      id: number;
      key: string;
      name: string;
      min: number;
      max: number;
      default: number;
      flags?: number;
    }>;
    capabilities?: ClapCapabilities;
    notePorts?: ClapNotePortsMeta;
    webviewUri?: string;
    mode: string;
  }>;
  requestWclapWebviewResource?: (
    trackId: string,
    deviceId: string,
    path: string,
  ) => Promise<{
    ok: boolean;
    path: string;
    mediaType: string;
    data: ArrayBuffer | null;
  }>;
  loadHrir?: (bytes: Uint8Array | ArrayBuffer) => Promise<{
    ok: boolean;
    byteLength: number;
    loadedSlots: number;
  }>;
  loadWeights?: (
    pluginId: string,
    bytes: Uint8Array | ArrayBuffer,
  ) => Promise<{
    ok: boolean;
    pluginId: string;
    byteLength: number;
    loadedSlots: number;
  }>;
  registerBuiltinPluginLoader?: (
    loader: (
      pluginId: string,
      trackId: string,
      slotId: string,
      opts?: {
        initialParams?: Record<string, number>;
        stateBase64?: string;
        index?: number;
      },
    ) => Promise<void>,
  ) => void;
  sendExternalNote?: (trackId: string, deviceId: string, event: ClapNoteEventPayload) => void;
  detachExternalPlugin?: (trackId: string, deviceId: string) => void;
  saveExternalState?: (trackId: string, deviceId: string) => Promise<string | null>;
  loadExternalState?: (
    trackId: string,
    deviceId: string,
    stateBase64: string,
  ) => Promise<Record<string, number> | null>;
}

const DEFAULT_CAPABILITIES: ClapCapabilities = {
  clapVersion: [1, 2, 11],
  params: true,
  latency: true,
  tail: false,
  audioPorts: true,
  sidechain: false,
  audioInputPorts: 1,
  audioOutputPorts: 1,
  notePorts: false,
  state: false,
  transport: true,
  isInstrument: false,
  webview: false,
};

const EMPTY_NOTE_PORTS: ClapNotePortsMeta = {
  inputs: [],
  outputs: [],
};

/**
 * Pure deterministic 64-hex BLAKE3 digest format check (zero regex).
 */
function isValidBlake3Hex(hex: string): boolean {
  if (typeof hex !== 'string' || hex.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = hex.charCodeAt(i);
    const isDigit = c >= 48 && c <= 57;
    const isLowerHex = c >= 97 && c <= 102;
    const isUpperHex = c >= 65 && c <= 70;
    if (!isDigit && !isLowerHex && !isUpperHex) return false;
  }
  return true;
}

let blake3EngineOverride: BufferSource | URL | string | null = null;
let blake3ExportsPromise: Promise<WasmExports> | null = null;

/**
 * Configures an explicit DSP binary source for BLAKE3 digest verification (useful in headless test runners).
 */
export function setBlake3EngineSource(source: BufferSource | URL | string | null): void {
  blake3EngineOverride = source;
  blake3ExportsPromise = null;
}

async function getBlake3Exports(source?: BufferSource | URL | string): Promise<WasmExports> {
  if (source !== undefined) {
    return instantiateEngine(source);
  }
  if (!blake3ExportsPromise) {
    blake3ExportsPromise = instantiateEngine(blake3EngineOverride ?? WASM_URL).catch((err) => {
      blake3ExportsPromise = null;
      throw err;
    });
  }
  return blake3ExportsPromise;
}

/**
 * Computes the canonical 64-character lowercase BLAKE3 hex digest of a plugin binary via `@rawchunks/dsp`.
 */
async function computeWclapBlake3(
  bytes: ArrayBuffer | Uint8Array,
  engineSource?: BufferSource | URL | string,
): Promise<string> {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const exports = await getBlake3Exports(engineSource);
  return bytesToHex(blake3DigestSync(exports, data));
}

/**
 * Verifies a plugin binary against its expected 64-hex BLAKE3 digest (fail-closed).
 */
export async function verifyWclapBlake3(
  bytes: ArrayBuffer | Uint8Array,
  expectedHex: string,
  engineSource?: BufferSource | URL | string,
): Promise<{ ok: boolean; actualHex: string; expectedHex: string }> {
  const normalizedExpected = expectedHex.trim().toLowerCase();
  if (!isValidBlake3Hex(normalizedExpected)) {
    return { ok: false, actualHex: '', expectedHex: normalizedExpected };
  }
  const actualHex = await computeWclapBlake3(bytes, engineSource);
  return {
    ok: actualHex === normalizedExpected,
    actualHex,
    expectedHex: normalizedExpected,
  };
}

/**
 * Verifies desktop `wclap-bridge` reactor ABI compatibility on a compiled plugin module.
 */
function checkWclapBridgeCompat(mod: WebAssembly.Module): WclapBridgeCompatibility {
  const exports = WebAssembly.Module.exports(mod);
  const names = new Set(exports.map((e) => e.name));
  const hasClapEntry = names.has('clap_entry');
  const hasMemory = names.has('memory');
  const hasFunctionTable = names.has('__indirect_function_table');
  const hasCabiRealloc = names.has('cabi_realloc');
  const hasAllocator = (names.has('malloc') || names.has('wclap_alloc') || hasCabiRealloc);
  return {
    compatible: hasClapEntry && hasMemory && hasFunctionTable && hasAllocator,
    hasClapEntry,
    hasMemory,
    hasFunctionTable,
    hasAllocator,
    hasCabiRealloc,
  };
}

// ---------- Byte-Exact `"RCST"` Binary State & Tagged Chunk Codecs (up to 16 MiB) ----------

function encodeTag4(tag: string): Uint8Array {
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    out[i] = i < tag.length ? tag.charCodeAt(i) & 0x7f : 0x20;
  }
  return out;
}

/**
 * Encodes parameter values + optional tagged binary chunks into the canonical `"RCST"` state envelope:
 * `['R','C','S','T'][count: u32 LE][count * (id: u32 LE, value: f64 LE)][tag: 4B, len: u32 LE, payload]*`.
 */
export function encodeRcstState(
  params: Record<string | number, number>,
  chunks: ReadonlyArray<RcstChunk> = [],
): Uint8Array {
  const entries = Object.entries(params)
    .map(([k, v]) => [Number(k), Number(v)] as const)
    .filter(([id, val]) => Number.isInteger(id) && id >= 0 && Number.isFinite(val))
    .sort((a, b) => a[0] - b[0]);

  let totalBytes = 8 + entries.length * 12;
  for (const ch of chunks) {
    totalBytes += 8 + ch.payload.byteLength;
  }
  if (totalBytes > CLAP_MAX_STATE_BYTES) {
    throw new Error('Plugin preset data exceeds maximum supported size');
  }

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  out[0] = 0x52; // R
  out[1] = 0x43; // C
  out[2] = 0x53; // S
  out[3] = 0x54; // T
  dv.setUint32(4, entries.length >>> 0, true);

  let pos = 8;
  for (const [id, val] of entries) {
    dv.setUint32(pos, id >>> 0, true);
    dv.setFloat64(pos + 4, val, true);
    pos += 12;
  }

  for (const ch of chunks) {
    out.set(encodeTag4(ch.tag), pos);
    dv.setUint32(pos + 4, ch.payload.byteLength >>> 0, true);
    out.set(ch.payload, pos + 8);
    pos += 8 + ch.payload.byteLength;
  }

  return out;
}

/**
 * Decodes an `"RCST"` binary state blob into its parameter map and trailing tagged binary chunks.
 */
export function decodeRcstState(bytes: Uint8Array): DecodedRcstState | null {
  if (bytes.byteLength < 8 || bytes.byteLength > CLAP_MAX_STATE_BYTES) return null;
  if (bytes[0] !== 0x52 || bytes[1] !== 0x43 || bytes[2] !== 0x53 || bytes[3] !== 0x54) {
    return null;
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint32(4, true);
  const paramEnd = 8 + count * 12;
  if (paramEnd > bytes.byteLength) return null;

  const params: Record<string, number> = {};
  for (let i = 0; i < count; i++) {
    const off = 8 + i * 12;
    const id = dv.getUint32(off, true);
    const val = dv.getFloat64(off + 4, true);
    if (Number.isFinite(val)) {
      params[String(id)] = val;
    }
  }

  const chunks: RcstChunk[] = [];
  let pos = paramEnd;
  while (pos + 8 <= bytes.byteLength) {
    const tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const len = dv.getUint32(pos + 4, true);
    pos += 8;
    if (pos + len > bytes.byteLength) return null;
    chunks.push({ tag, payload: bytes.slice(pos, pos + len) });
    pos += len;
  }

  return { params, chunks };
}

/**
 * Inserts or replaces a single tagged chunk inside an `"RCST"` state blob without disturbing existing parameters or other chunks.
 */
function upsertRcstChunk(
  stateBytes: Uint8Array,
  tag: RcstChunkTag,
  payload: Uint8Array,
): Uint8Array {
  const decoded = decodeRcstState(stateBytes) ?? { params: {}, chunks: [] };
  const nextChunks = decoded.chunks.filter((c) => c.tag !== tag);
  nextChunks.push({ tag, payload: payload.slice() });
  return encodeRcstState(decoded.params, nextChunks);
}

/** Encodes a `.nam` JSON string or binary capture payload into a `"NAM2"` chunk for `amp`. */
function encodeNam2Chunk(namJsonOrBinary: string | Uint8Array): RcstChunk {
  const payload =
    typeof namJsonOrBinary === 'string'
      ? new TextEncoder().encode(namJsonOrBinary)
      : namJsonOrBinary.slice();
  return { tag: RCST_CHUNKS.NAM2, payload };
}

/** Encodes a studio cabinet IR (`.wav` bytes or raw `Float32Array` taps) into a `"CAB1"` chunk for `amp`. */
function encodeCab1Chunk(tapsOrWav: Float32Array | Uint8Array): RcstChunk {
  if (tapsOrWav instanceof Uint8Array) {
    return { tag: RCST_CHUNKS.CAB1, payload: tapsOrWav.slice() };
  }
  const out = new Uint8Array(tapsOrWav.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < tapsOrWav.length; i++) {
    dv.setFloat32(i * 4, Number.isFinite(tapsOrWav[i]) ? tapsOrWav[i] : 0, true);
  }
  return { tag: RCST_CHUNKS.CAB1, payload: out };
}

/** Encodes a 32-band Glasberg-Moore ERB spectral target curve (dB offsets) into a `"REF1"` chunk for `Balance`. */
function encodeRef1Chunk(erbCurveDb: ArrayLike<number>): RcstChunk {
  const out = new Uint8Array(32 * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 32; i++) {
    const raw = i < erbCurveDb.length ? Number(erbCurveDb[i]) : 0;
    const clamped = Number.isFinite(raw) ? Math.max(-24, Math.min(24, raw)) : 0;
    dv.setFloat32(i * 4, clamped, true);
  }
  return { tag: RCST_CHUNKS.REF1, payload: out };
}

/**
 * Encodes 3D object trajectory keyframes into an `"ORB1"` chunk for `Orbit` (`space.wasm`):
 * `[count: u32 LE][count * (t_sec: f32, az_deg: f32, el_deg: f32, dist_m: f32)]`.
 */
export function encodeOrb1Chunk(keyframes: ReadonlyArray<OrbitTrajectoryKeyframe>): RcstChunk {
  const sorted = [...keyframes]
    .filter((k) => Number.isFinite(k.timeSec) && k.timeSec >= 0)
    .sort((a, b) => a.timeSec - b.timeSec)
    .slice(0, 64);
  const out = new Uint8Array(4 + sorted.length * 16);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, sorted.length >>> 0, true);
  for (let i = 0; i < sorted.length; i++) {
    const off = 4 + i * 16;
    const kf = sorted[i];
    dv.setFloat32(off + 0, kf.timeSec, true);
    dv.setFloat32(off + 4, Math.max(-180, Math.min(180, kf.azimuthDeg)), true);
    dv.setFloat32(off + 8, Math.max(-90, Math.min(90, kf.elevationDeg)), true);
    dv.setFloat32(off + 12, Math.max(0.2, Math.min(20, kf.distance)), true);
  }
  return { tag: RCST_CHUNKS.ORB1, payload: out };
}

/** Decodes an `"ORB1"` chunk payload back into sorted 3D orbit trajectory keyframes. */
export function decodeOrb1Chunk(payload: Uint8Array): OrbitTrajectoryKeyframe[] | null {
  if (payload.byteLength < 4) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const rawCount = dv.getUint32(0, true);
  const maxFit = Math.floor((payload.byteLength - 4) / 16);
  const count = Math.min(rawCount, maxFit, 64);
  const out: OrbitTrajectoryKeyframe[] = [];
  for (let i = 0; i < count; i++) {
    const off = 4 + i * 16;
    out.push({
      timeSec: dv.getFloat32(off + 0, true),
      azimuthDeg: dv.getFloat32(off + 4, true),
      elevationDeg: dv.getFloat32(off + 8, true),
      distance: dv.getFloat32(off + 12, true),
    });
  }
  return out;
}

// Portable 71-byte WASM trampoline for clap_input_events_t (size: (i32)->i32, get: (i32,i32)->i32)
// Portable WASM trampoline for clap_input_events_t (s: size, g: get) + clap_output_events_t (p: try_push)
// Exports: s(list)->i32, g(list,idx)->i32, p(list,ev)->i32
const CLAP_EVENTS_TRAMPOLINE_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x0c, 0x02,
  0x60, 0x01, 0x7f, 0x01, 0x7f,
  0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x02, 0x19, 0x03,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x73, 0x00, 0x00,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x67, 0x00, 0x01,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x70, 0x00, 0x01,
  0x07, 0x0d, 0x03,
  0x01, 0x73, 0x00, 0x00,
  0x01, 0x67, 0x00, 0x01,
  0x01, 0x70, 0x00, 0x02,
]);

// Portable 48-byte WASM trampoline for clap_ostream_t.write / clap_istream_t.read: (i32,i32,i64)->i64
const CLAP_STREAM_TRAMPOLINE_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x08, 0x01,
  0x60, 0x03, 0x7f, 0x7f, 0x7e, 0x01, 0x7e,
  0x02, 0x11, 0x02,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x77, 0x00, 0x00,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x72, 0x00, 0x00,
  0x07, 0x09, 0x02,
  0x01, 0x77, 0x00, 0x00,
  0x01, 0x72, 0x00, 0x01,
]);

let cachedEventsTrampMod: WebAssembly.Module | null = null;
let cachedStreamTrampMod: WebAssembly.Module | null = null;

export function getEventsTrampolineModule(): WebAssembly.Module {
  if (!cachedEventsTrampMod) {
    cachedEventsTrampMod = new WebAssembly.Module(CLAP_EVENTS_TRAMPOLINE_WASM);
  }
  return cachedEventsTrampMod;
}

export function getStreamTrampolineModule(): WebAssembly.Module {
  if (!cachedStreamTrampMod) {
    cachedStreamTrampMod = new WebAssembly.Module(CLAP_STREAM_TRAMPOLINE_WASM);
  }
  return cachedStreamTrampMod;
}

function createSandboxedWasiImports(): WebAssembly.Imports {
  return {
    wasi_snapshot_preview1: {
      proc_exit: () => {},
      fd_write: () => 0,
      fd_close: () => 0,
      fd_seek: () => 0,
      fd_read: () => 0,
      environ_sizes_get: () => 0,
      environ_get: () => 0,
      args_sizes_get: () => 0,
      args_get: () => 0,
      clock_time_get: () => 0,
      random_get: () => 0,
    },
  };
}

function isRelativeWebviewPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('//')) return false;
  const colonIdx = trimmed.indexOf(':');
  const slashIdx = trimmed.indexOf('/');
  if (colonIdx >= 0 && (slashIdx < 0 || colonIdx < slashIdx)) return false;
  return true;
}

function readCStr(memory: WebAssembly.Memory, ptr: number, maxLen = 256): string {
  if (!ptr || ptr >= memory.buffer.byteLength) return '';
  const u8 = new Uint8Array(memory.buffer, ptr, Math.min(maxLen, memory.buffer.byteLength - ptr));
  let end = 0;
  while (end < u8.length && u8[end] !== 0) end++;
  let s = '';
  for (let i = 0; i < end; i++) s += String.fromCharCode(u8[i]);
  return s;
}

export function allocZeroed(
  memory: WebAssembly.Memory,
  alloc: (n: number) => number,
  byteLength: number,
): number {
  const ptr = alloc(byteLength) >>> 0;
  if (ptr > 0 && ptr + byteLength <= memory.buffer.byteLength) {
    new Uint8Array(memory.buffer, ptr, byteLength).fill(0);
  }
  return ptr;
}

/**
 * Allocates a full 48-byte zero-initialized `clap_host_t` struct (CLAP 1.2.11 wasm32 ABI),
 * including the trailing `request_callback` pointer at offset +44..+47.
 */
export function allocClapHost(
  memory: WebAssembly.Memory,
  alloc: (n: number) => number,
  name = 'Studio',
  vendor = 'Studio',
): number {
  const hostPtr = allocZeroed(memory, alloc, 48);
  const hostNamePtr = writeCStr(memory, alloc, name);
  const hostVendorPtr = writeCStr(memory, alloc, vendor);
  const dvHost = new DataView(memory.buffer);
  dvHost.setUint32(hostPtr + 0, 1, true);
  dvHost.setUint32(hostPtr + 4, 2, true);
  dvHost.setUint32(hostPtr + 8, 11, true);
  dvHost.setUint32(hostPtr + 16, hostNamePtr, true);
  dvHost.setUint32(hostPtr + 20, hostVendorPtr, true);
  return hostPtr;
}

function writeCStr(memory: WebAssembly.Memory, alloc: (n: number) => number, str: string): number {
  const ptr = alloc(str.length + 1);
  const u8 = new Uint8Array(memory.buffer, ptr, str.length + 1);
  for (let i = 0; i < str.length; i++) u8[i] = str.charCodeAt(i) & 0x7f;
  u8[str.length] = 0;
  return ptr;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  return Buffer.from(bytes).toString('base64');
}

export function base64ToBytes(b64: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const buf = Buffer.from(b64, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

interface ProbeSession {
  memory: WebAssembly.Memory;
  table: WebAssembly.Table;
  alloc: (n: number) => number;
  free: (p: number) => void;
  clapVersion: [number, number, number];
  pluginPtr: number;
  descPtr: number;
  hasLoadHrir: boolean;
  hasLoadWeights: boolean;
  wclapBridgeCompat: WclapBridgeCompatibility;
  fnDestroy: (p: number) => void;
  fnGetExt: (p: number, idPtr: number) => number;
  fnActivate: (p: number, sr: number, minF: number, maxF: number) => number;
  fnDeactivate: (p: number) => void;
  cleanup: () => void;
}

async function openClapSession(source: ArrayBuffer | Uint8Array | WebAssembly.Module): Promise<ProbeSession> {
  const imports = createSandboxedWasiImports();
  let mod: WebAssembly.Module;
  if (source instanceof WebAssembly.Module) {
    mod = source;
  } else {
    const u8 = source instanceof Uint8Array ? source : new Uint8Array(source);
    const copy = new Uint8Array(u8.byteLength);
    copy.set(u8);
    mod = await WebAssembly.compile(copy.buffer);
  }
  const wclapBridgeCompat = checkWclapBridgeCompat(mod);
  const instance = await WebAssembly.instantiate(mod, imports);

  const exp = instance.exports as Record<string, unknown>;
  const memory = exp.memory as WebAssembly.Memory | undefined;
  const table = exp.__indirect_function_table as WebAssembly.Table | undefined;
  const alloc = (exp.malloc || exp.wclap_alloc) as ((n: number) => number) | undefined;
  const free = ((exp.free || exp.wclap_free) as ((p: number) => void) | undefined) ?? (() => {});
  const rawEntry = exp.clap_entry as { value?: number } | number | undefined;

  if (!memory || !table || !alloc || rawEntry === undefined) {
    throw new Error('Selected file is not a compatible audio plugin');
  }

  const entryPtr =
    (typeof rawEntry === 'object' && rawEntry !== null && 'value' in rawEntry
      ? Number(rawEntry.value)
      : Number(rawEntry)) >>> 0;

  const dv = new DataView(memory.buffer);
  const clapVersion: [number, number, number] = [
    dv.getUint32(entryPtr + 0, true),
    dv.getUint32(entryPtr + 4, true),
    dv.getUint32(entryPtr + 8, true),
  ];
  const entryInitIdx = dv.getUint32(entryPtr + 12, true);
  const entryGetFactoryIdx = dv.getUint32(entryPtr + 20, true);

  const emptyStr = writeCStr(memory, alloc, '');
  if (entryInitIdx) {
    (table.get(entryInitIdx) as (p: number) => number)(emptyStr);
  }

  const facIdStr = writeCStr(memory, alloc, 'clap.plugin-factory');
  const factoryPtr = ((table.get(entryGetFactoryIdx) as (s: number) => number)(facIdStr) >>> 0);
  if (!factoryPtr) {
    throw new Error('Plugin factory is unavailable');
  }

  const dvFac = new DataView(memory.buffer);
  const getDescIdx = dvFac.getUint32(factoryPtr + 4, true);
  const createPluginIdx = dvFac.getUint32(factoryPtr + 8, true);

  const descPtr = ((table.get(getDescIdx) as (f: number, i: number) => number)(factoryPtr, 0) >>> 0);
  if (!descPtr) {
    throw new Error('Plugin descriptor is unavailable');
  }
  const idPtr = new DataView(memory.buffer).getUint32(descPtr + 12, true);

  const hostPtr = allocClapHost(memory, alloc, 'Studio', 'Studio');

  const pluginPtr =
    ((table.get(createPluginIdx) as (f: number, h: number, id: number) => number)(
      factoryPtr,
      hostPtr,
      idPtr,
    ) >>> 0);
  if (!pluginPtr) {
    throw new Error('Plugin instantiation failed');
  }

  const dvP = new DataView(memory.buffer);
  const fnInit = table.get(dvP.getUint32(pluginPtr + 8, true)) as (p: number) => number;
  const fnDestroy = table.get(dvP.getUint32(pluginPtr + 12, true)) as (p: number) => void;
  const fnActivate = table.get(dvP.getUint32(pluginPtr + 16, true)) as (
    p: number,
    sr: number,
    minF: number,
    maxF: number,
  ) => number;
  const fnDeactivate = table.get(dvP.getUint32(pluginPtr + 20, true)) as (p: number) => void;
  const fnGetExt = table.get(dvP.getUint32(pluginPtr + 40, true)) as (p: number, id: number) => number;

  if (!fnInit(pluginPtr)) {
    fnDestroy(pluginPtr);
    throw new Error('Plugin initialization failed');
  }

  const hasLoadHrir = typeof exp.load_hrir === 'function';
  const hasLoadWeights = typeof exp.load_weights === 'function';
  let closed = false;
  return {
    memory,
    table,
    alloc,
    free,
    clapVersion,
    pluginPtr,
    descPtr,
    hasLoadHrir,
    hasLoadWeights,
    wclapBridgeCompat,
    fnDestroy,
    fnGetExt,
    fnActivate,
    fnDeactivate,
    cleanup: () => {
      if (closed) return;
      closed = true;
      try {
        fnDestroy(pluginPtr);
      } catch (err) {
        console.warn('[wclap] temporary probe instance destroy failed:', err);
      }
    },
  };
}

function queryExtension(session: ProbeSession, extId: string): number {
  const ptr = writeCStr(session.memory, session.alloc, extId);
  const extPtr = session.fnGetExt(session.pluginPtr, ptr) >>> 0;
  session.free(ptr);
  return extPtr;
}

/**
 * Introspect a compiled `.wclap` / `.wasm` binary via its real CLAP 1.2.11 C-ABI:
 * reads descriptor metadata, `clap.params` (with stepped/readonly flags), `clap.latency`,
 * `clap.audio-ports`, `clap.note-ports`, `clap.state`, and `clap.transport` capabilities.
 */
export async function probeWclapModule(
  source: ArrayBuffer | Uint8Array | WebAssembly.Module,
): Promise<WclapProbeResult> {
  const session = await openClapSession(source);
  try {
    const dvDesc = new DataView(session.memory.buffer);
    const id = readCStr(session.memory, dvDesc.getUint32(session.descPtr + 12, true));
    const name = readCStr(session.memory, dvDesc.getUint32(session.descPtr + 16, true));
    const vendor = readCStr(session.memory, dvDesc.getUint32(session.descPtr + 20, true));
    const description = readCStr(session.memory, dvDesc.getUint32(session.descPtr + 40, true));
    const featuresPtr = dvDesc.getUint32(session.descPtr + 44, true);

    const features: string[] = [];
    if (featuresPtr) {
      const dvFeat = new DataView(session.memory.buffer);
      for (let i = 0; i < 32; i++) {
        const off = featuresPtr + i * 4;
        if (off + 4 > session.memory.buffer.byteLength) break;
        const fp = dvFeat.getUint32(off, true);
        if (!fp) break;
        features.push(readCStr(session.memory, fp));
      }
    }

    // 1. clap.params
    const params: PluginParamSpec[] = [];
    const paramsExtPtr = queryExtension(session, 'clap.params');
    if (paramsExtPtr) {
      const dvPar = new DataView(session.memory.buffer);
      const countFn = session.table.get(dvPar.getUint32(paramsExtPtr + 0, true)) as (p: number) => number;
      const infoFn = session.table.get(dvPar.getUint32(paramsExtPtr + 4, true)) as (
        p: number,
        idx: number,
        info: number,
      ) => number;
      const count = countFn(session.pluginPtr) >>> 0;
      const infoBuf = session.alloc(1328);
      for (let i = 0; i < count; i++) {
        if (infoFn(session.pluginPtr, i, infoBuf)) {
          const dvi = new DataView(session.memory.buffer);
          const pid = dvi.getUint32(infoBuf + 0, true);
          const flags = dvi.getUint32(infoBuf + 4, true);
          const pname = readCStr(session.memory, infoBuf + 12, 256);
          const min = dvi.getFloat64(infoBuf + 1296, true);
          const max = dvi.getFloat64(infoBuf + 1304, true);
          const def = dvi.getFloat64(infoBuf + 1312, true);
          const isReadonly = (flags & CLAP_PARAM_IS_READONLY) !== 0;
          const isStepped = (flags & CLAP_PARAM_IS_STEPPED) !== 0;
          params.push({
            id: pid,
            key: String(pid),
            name: pname,
            min,
            max,
            default: def,
            defaultValue: def,
            flags,
            ...(isReadonly ? { readonly: true } : {}),
            ...(isStepped ? { stepped: true, step: 1 } : {}),
          });
        }
      }
      session.free(infoBuf);
    }

    // 2. clap.latency & clap.tail (queried while activated at 48 kHz)
    const latencyExtPtr = queryExtension(session, 'clap.latency');
    const tailExtPtr = queryExtension(session, 'clap.tail');
    let latencySamples = 0;
    let tailSamples = 0;
    if (latencyExtPtr || tailExtPtr) {
      session.fnActivate(session.pluginPtr, 48000, 1, 1024);
      if (latencyExtPtr) {
        const getLatFn = session.table.get(
          new DataView(session.memory.buffer).getUint32(latencyExtPtr + 0, true),
        ) as (p: number) => number;
        latencySamples = getLatFn(session.pluginPtr) >>> 0;
      }
      if (tailExtPtr) {
        const getTailFn = session.table.get(
          new DataView(session.memory.buffer).getUint32(tailExtPtr + 0, true),
        ) as (p: number) => number;
        tailSamples = getTailFn(session.pluginPtr) >>> 0;
      }
      session.fnDeactivate(session.pluginPtr);
    }

    // 3. clap.audio-ports (detects external stereo sidechain input port 1)
    const audioPortsExtPtr = queryExtension(session, 'clap.audio-ports');
    let audioInputPorts = 1;
    let audioOutputPorts = 1;
    if (audioPortsExtPtr) {
      const dvAp = new DataView(session.memory.buffer);
      const countFn = session.table.get(dvAp.getUint32(audioPortsExtPtr + 0, true)) as (
        p: number,
        isInput: number,
      ) => number;
      audioInputPorts = countFn(session.pluginPtr, 1) >>> 0;
      audioOutputPorts = countFn(session.pluginPtr, 0) >>> 0;
    }
    const sidechain = audioInputPorts >= 2;

    // 4. clap.note-ports
    const notePortsExtPtr = queryExtension(session, 'clap.note-ports');
    const notePorts: ClapNotePortsMeta = { inputs: [], outputs: [] };
    if (notePortsExtPtr) {
      const dvNp = new DataView(session.memory.buffer);
      const countFn = session.table.get(dvNp.getUint32(notePortsExtPtr + 0, true)) as (
        p: number,
        isInput: number,
      ) => number;
      const getFn = session.table.get(dvNp.getUint32(notePortsExtPtr + 4, true)) as (
        p: number,
        idx: number,
        isInput: number,
        info: number,
      ) => number;
      const infoBuf = session.alloc(272);
      for (const isInput of [1, 0]) {
        const count = countFn(session.pluginPtr, isInput) >>> 0;
        const target = isInput ? notePorts.inputs : notePorts.outputs;
        for (let i = 0; i < count; i++) {
          if (getFn(session.pluginPtr, i, isInput, infoBuf)) {
            const dvn = new DataView(session.memory.buffer);
            const portId = dvn.getUint32(infoBuf + 0, true);
            const supportedDialects = dvn.getUint32(infoBuf + 4, true);
            const preferredDialect = dvn.getUint32(infoBuf + 8, true);
            const portName = readCStr(session.memory, infoBuf + 12, 256);
            target.push({
              id: portId,
              name: portName,
              supportedDialects,
              preferredDialect,
              supportsClap: (supportedDialects & CLAP_NOTE_DIALECT_CLAP) !== 0,
              supportsMidi: (supportedDialects & CLAP_NOTE_DIALECT_MIDI) !== 0,
              supportsMpe: (supportedDialects & CLAP_NOTE_DIALECT_MIDI_MPE) !== 0,
            });
          }
        }
      }
      session.free(infoBuf);
    }

    // 5. clap.state & official clap.webview/3 (get_uri + relative get_resource via clap_ostream_t)
    const stateExtPtr = queryExtension(session, 'clap.state');
    const webviewExtPtr = queryExtension(session, 'clap.webview/3');
    let webviewUri: string | undefined;
    let webviewHtml: string | undefined;

    if (webviewExtPtr !== 0) {
      const dvWv = new DataView(session.memory.buffer);
      const getUriIdx = dvWv.getUint32(webviewExtPtr + 0, true);
      const getResIdx = dvWv.getUint32(webviewExtPtr + 4, true);

      let rawUri = '';
      if (getUriIdx !== 0) {
        const getUriFn = session.table.get(getUriIdx) as
          | ((p: number, uriPtr: number, cap: number) => number)
          | null;
        if (typeof getUriFn === 'function') {
          let cap = 1024;
          let uriPtr = allocZeroed(session.memory, session.alloc, cap);
          try {
            if (uriPtr) {
              let need = getUriFn(session.pluginPtr, uriPtr, cap >>> 0) | 0;
              if (need > cap && need <= 65536) {
                session.free(uriPtr);
                cap = need + 1;
                uriPtr = allocZeroed(session.memory, session.alloc, cap);
                if (uriPtr) {
                  need = getUriFn(session.pluginPtr, uriPtr, cap >>> 0) | 0;
                }
              }
              if (uriPtr && need >= 0) {
                rawUri = readCStr(session.memory, uriPtr, cap).trim();
              }
            }
          } finally {
            if (uriPtr) session.free(uriPtr);
          }
        }
      }

      if (rawUri) {
        if (isAllowedWebviewUrl(rawUri)) {
          webviewUri = rawUri;
        } else if (isRelativeWebviewPath(rawUri) && getResIdx !== 0) {
          const getResFn = session.table.get(getResIdx) as
            | ((
                p: number,
                pathPtr: number,
                mimePtr: number,
                mimeCap: number,
                ostreamPtr: number,
              ) => number)
            | null;
          if (typeof getResFn === 'function') {
            const chunks: Uint8Array[] = [];
            let totalLen = 0;
            const streamTramp = new WebAssembly.Instance(getStreamTrampolineModule(), {
              env: {
                w: (_streamPtr: number, bufPtr: number, size: bigint): bigint => {
                  const n = Number(size);
                  if (
                    n <= 0 ||
                    totalLen + n > CLAP_MAX_STATE_BYTES ||
                    bufPtr <= 0 ||
                    bufPtr + n > session.memory.buffer.byteLength
                  ) {
                    return -1n;
                  }
                  const slice = new Uint8Array(session.memory.buffer, bufPtr, n).slice();
                  chunks.push(slice);
                  totalLen += n;
                  return BigInt(n);
                },
                r: (): bigint => 0n,
              },
            });
            const streamIdx = session.table.grow(1);
            session.table.set(streamIdx, streamTramp.exports.w as Function);
            const pathPtr = writeCStr(session.memory, session.alloc, rawUri);
            const mimeCap = 256;
            const mimePtr = allocZeroed(session.memory, session.alloc, mimeCap);
            const ostreamPtr = session.alloc(8);
            try {
              if (pathPtr && mimePtr && ostreamPtr) {
                const dvStream = new DataView(session.memory.buffer);
                dvStream.setUint32(ostreamPtr + 0, 0, true);
                dvStream.setUint32(ostreamPtr + 4, streamIdx, true);
                const ok =
                  getResFn(
                    session.pluginPtr,
                    pathPtr,
                    mimePtr,
                    mimeCap >>> 0,
                    ostreamPtr,
                  ) | 0;
                const mediaType = readCStr(session.memory, mimePtr, mimeCap).trim().toLowerCase();
                if (ok !== 0 && totalLen > 0 && (!mediaType || mediaType.includes('html'))) {
                  const merged = new Uint8Array(totalLen);
                  let offset = 0;
                  for (const c of chunks) {
                    merged.set(c, offset);
                    offset += c.byteLength;
                  }
                  const decoded = new TextDecoder('utf-8').decode(merged);
                  if (decoded.trim().length > 0) {
                    webviewUri = rawUri;
                    webviewHtml = decoded;
                  }
                }
              }
            } finally {
              if (pathPtr) session.free(pathPtr);
              if (mimePtr) session.free(mimePtr);
              if (ostreamPtr) session.free(ostreamPtr);
            }
          }
        }
      }
    }

    const hasRealWebview = Boolean(
      (webviewHtml && webviewHtml.trim().length > 0) ||
      (webviewUri && isAllowedWebviewUrl(webviewUri)),
    );

    // 6. Spec-exact core CLAP 1.2 transport (`clap_process_t.transport` + `CLAP_EVENT_TRANSPORT`, NO fake `clap.transport` query!)
    const hasTransport =
      session.clapVersion[0] > 1 ||
      (session.clapVersion[0] === 1 && session.clapVersion[1] >= 2);

    const hasNotePorts =
      notePortsExtPtr !== 0 && (notePorts.inputs.length > 0 || notePorts.outputs.length > 0);
    const hasAudioEffectFeature = features.some((f) => f === 'audio-effect');
    const isInstrument =
      features.some((f) => f === 'instrument' || f === 'synthesizer' || f === 'sampler') ||
      id === SYNTH_PLUGIN_ID ||
      (!hasAudioEffectFeature && notePorts.inputs.length > 0);

    return {
      id,
      name,
      vendor,
      description,
      features,
      params,
      latencySamples,
      tailSamples,
      sidechain,
      audioInputPorts,
      audioOutputPorts,
      hasCabiRealloc: session.wclapBridgeCompat.hasCabiRealloc,
      hasLoadHrir: session.hasLoadHrir,
      hasLoadWeights: session.hasLoadWeights,
      wclapBridgeCompat: session.wclapBridgeCompat,
      capabilities: {
        clapVersion: session.clapVersion,
        params: paramsExtPtr !== 0,
        latency: latencyExtPtr !== 0,
        tail: tailExtPtr !== 0,
        audioPorts: audioPortsExtPtr !== 0,
        sidechain,
        audioInputPorts,
        audioOutputPorts,
        notePorts: hasNotePorts,
        state: stateExtPtr !== 0,
        transport: hasTransport,
        isInstrument,
        webview: hasRealWebview,
      },
      notePorts,
      ...(webviewUri ? { webviewUri } : {}),
      ...(webviewHtml ? { webviewHtml } : {}),
    };
  } finally {
    session.cleanup();
  }
}

/**
 * Serialize a plugin's binary `clap.state` snapshot to base64 by flushing current parameters
 * and invoking the plugin's real `clap.state.save(plugin, ostream)` C-ABI function.
 */
export async function serializeWclapState(
  source: ArrayBuffer | Uint8Array | WebAssembly.Module,
  params: Record<string | number, number>,
): Promise<string | null> {
  const session = await openClapSession(source);
  try {
    const stateExtPtr = queryExtension(session, 'clap.state');
    if (!stateExtPtr) return null;

    // Apply current parameter values via clap.params.flush before calling clap.state.save
    const paramsExtPtr = queryExtension(session, 'clap.params');
    const entries = Object.entries(params)
      .map(([k, v]) => [Number(k), Number(v)] as const)
      .filter(([id, val]) => Number.isFinite(id) && Number.isFinite(val));

    if (paramsExtPtr && entries.length > 0) {
      const flushIdx = new DataView(session.memory.buffer).getUint32(paramsExtPtr + 20, true);
      if (flushIdx) {
        const flushFn = session.table.get(flushIdx) as (
          p: number,
          inEv: number,
          outEv: number,
        ) => void;
        const poolPtr = allocZeroed(session.memory, session.alloc, entries.length * 48);
        const inEvPtr = allocZeroed(session.memory, session.alloc, 12);
        const outEvPtr = allocZeroed(session.memory, session.alloc, 8);
        const tramp = new WebAssembly.Instance(getEventsTrampolineModule(), {
          env: {
            s: () => entries.length,
            g: (_list: number, idx: number) => poolPtr + (idx >>> 0) * 48,
            p: () => 0,
          },
        });
        const baseIdx = session.table.grow(3);
        session.table.set(baseIdx, tramp.exports.s as Function);
        session.table.set(baseIdx + 1, tramp.exports.g as Function);
        session.table.set(baseIdx + 2, tramp.exports.p as Function);

        const dv = new DataView(session.memory.buffer);
        for (let i = 0; i < entries.length; i++) {
          const [pid, val] = entries[i];
          const base = poolPtr + i * 48;
          dv.setUint32(base + 0, 48, true);
          dv.setUint32(base + 4, 0, true);
          dv.setUint16(base + 8, 0, true);
          dv.setUint16(base + 10, CLAP_EVENT_PARAM_VALUE, true);
          dv.setUint32(base + 12, 0, true);
          dv.setUint32(base + 16, pid >>> 0, true);
          dv.setUint32(base + 20, 0, true);
          dv.setInt32(base + 24, -1, true);
          dv.setInt16(base + 28, -1, true);
          dv.setInt16(base + 30, -1, true);
          dv.setInt16(base + 32, -1, true);
          dv.setFloat64(base + 40, val, true);
        }
        dv.setUint32(inEvPtr + 0, 0, true);
        dv.setUint32(inEvPtr + 4, baseIdx, true);
        dv.setUint32(inEvPtr + 8, baseIdx + 1, true);
        dv.setUint32(outEvPtr + 0, 0, true);
        dv.setUint32(outEvPtr + 4, baseIdx + 2, true);
        flushFn(session.pluginPtr, inEvPtr, outEvPtr);
        session.free(poolPtr);
        session.free(inEvPtr);
        session.free(outEvPtr);
      }
    }

    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    const streamTramp = new WebAssembly.Instance(getStreamTrampolineModule(), {
      env: {
        w: (_streamPtr: number, bufPtr: number, size: bigint): bigint => {
          const n = Number(size);
          if (
            n <= 0 ||
            totalLen + n > CLAP_MAX_STATE_BYTES ||
            bufPtr <= 0 ||
            bufPtr + n > session.memory.buffer.byteLength
          ) {
            return -1n;
          }
          const slice = new Uint8Array(session.memory.buffer, bufPtr, n).slice();
          chunks.push(slice);
          totalLen += n;
          return BigInt(n);
        },
        r: (): bigint => 0n,
      },
    });
    const streamIdx = session.table.grow(1);
    session.table.set(streamIdx, streamTramp.exports.w as Function);

    const ostreamPtr = session.alloc(8);
    const dvStream = new DataView(session.memory.buffer);
    dvStream.setUint32(ostreamPtr + 0, 0, true);
    dvStream.setUint32(ostreamPtr + 4, streamIdx, true);

    const saveFn = session.table.get(
      new DataView(session.memory.buffer).getUint32(stateExtPtr + 0, true),
    ) as (p: number, stream: number) => number;
    const ok = saveFn(session.pluginPtr, ostreamPtr);
    session.free(ostreamPtr);
    if (!ok) return null;

    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return bytesToBase64(merged);
  } finally {
    session.cleanup();
  }
}

/**
 * Restore a base64 `clap.state` snapshot via the plugin's real `clap.state.load(plugin, istream)`
 * C-ABI function and read back all restored parameter values via `clap.params.get_value`.
 */
async function deserializeWclapState(
  source: ArrayBuffer | Uint8Array | WebAssembly.Module,
  stateBase64: string,
): Promise<Record<string, number> | null> {
  if (!stateBase64) return null;
  let stateBytes: Uint8Array;
  try {
    stateBytes = base64ToBytes(stateBase64);
  } catch (err) {
    console.warn('[wclap] invalid base64 state payload:', err);
    return null;
  }
  if (stateBytes.byteLength === 0 || stateBytes.byteLength > CLAP_MAX_STATE_BYTES) return null;

  const session = await openClapSession(source);
  try {
    const stateExtPtr = queryExtension(session, 'clap.state');
    if (!stateExtPtr) return null;

    let readPos = 0;
    const streamTramp = new WebAssembly.Instance(getStreamTrampolineModule(), {
      env: {
        w: (): bigint => -1n,
        r: (_streamPtr: number, bufPtr: number, size: bigint): bigint => {
          const want = Number(size);
          if (want <= 0 || readPos >= stateBytes.byteLength) return 0n;
          const avail = Math.min(want, stateBytes.byteLength - readPos);
          if (bufPtr <= 0 || bufPtr + avail > session.memory.buffer.byteLength) return -1n;
          new Uint8Array(session.memory.buffer, bufPtr, avail).set(
            stateBytes.subarray(readPos, readPos + avail),
          );
          readPos += avail;
          return BigInt(avail);
        },
      },
    });
    const streamIdx = session.table.grow(1);
    session.table.set(streamIdx, streamTramp.exports.r as Function);

    const istreamPtr = session.alloc(8);
    const dvStream = new DataView(session.memory.buffer);
    dvStream.setUint32(istreamPtr + 0, 0, true);
    dvStream.setUint32(istreamPtr + 4, streamIdx, true);

    const loadFn = session.table.get(
      new DataView(session.memory.buffer).getUint32(stateExtPtr + 4, true),
    ) as (p: number, stream: number) => number;
    const ok = loadFn(session.pluginPtr, istreamPtr);
    session.free(istreamPtr);
    if (!ok) return null;

    const restored: Record<string, number> = {};
    const paramsExtPtr = queryExtension(session, 'clap.params');
    if (paramsExtPtr) {
      const dvPar = new DataView(session.memory.buffer);
      const countFn = session.table.get(dvPar.getUint32(paramsExtPtr + 0, true)) as (p: number) => number;
      const infoFn = session.table.get(dvPar.getUint32(paramsExtPtr + 4, true)) as (
        p: number,
        idx: number,
        info: number,
      ) => number;
      const getValFn = session.table.get(dvPar.getUint32(paramsExtPtr + 8, true)) as (
        p: number,
        id: number,
        outVal: number,
      ) => number;

      const count = countFn(session.pluginPtr) >>> 0;
      const infoBuf = session.alloc(1328);
      const valBuf = session.alloc(8);
      for (let i = 0; i < count; i++) {
        if (!infoFn(session.pluginPtr, i, infoBuf)) continue;
        const dvi = new DataView(session.memory.buffer);
        const pid = dvi.getUint32(infoBuf + 0, true);
        const flags = dvi.getUint32(infoBuf + 4, true);
        if ((flags & CLAP_PARAM_IS_READONLY) !== 0) continue;
        if (getValFn(session.pluginPtr, pid, valBuf)) {
          const val = new DataView(session.memory.buffer).getFloat64(valBuf, true);
          if (Number.isFinite(val)) {
            restored[String(pid)] = val;
          }
        }
      }
      session.free(infoBuf);
      session.free(valBuf);
    }

    return restored;
  } finally {
    session.cleanup();
  }
}

export type ShelfAssetKey = 'hrir' | 'amp' | 'denoise';

const SHELF_ASSET_URLS: Readonly<Record<ShelfAssetKey, string>> = {
  hrir: HRIR_URL,
  amp: AMP_ASSET_URL,
  denoise: DENOISE_ASSET_URL,
};

const PLUGIN_WEIGHT_ASSET_KEY: Readonly<Record<string, 'amp' | 'denoise'>> = {
  [AMP_PLUGIN_ID]: 'amp',
  [DENOISE_PLUGIN_ID]: 'denoise',
};

export function resolvePluginWeightAssetKey(pluginId?: string | null): 'amp' | 'denoise' | null {
  if (!pluginId) return null;
  return PLUGIN_WEIGHT_ASSET_KEY[pluginId] ?? null;
}

export const RETIRED_PLUGIN_IDS = [
  'space.rawchunks.tape',
  'space.rawchunks.fold',
  'space.rawchunks.hall',
  'space.rawchunks.glue',
  'space.rawchunks.transient',
] as const;

function readMigratedNum(
  params: Record<string, number | string | boolean> | undefined,
  keys: readonly string[],
  defaultVal: number,
): number {
  if (!params) return defaultVal;
  for (const k of keys) {
    const raw = params[k];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return defaultVal;
}

function clampMigrated(val: number, lo: number, hi: number): number {
  return val < lo ? lo : val > hi ? hi : val;
}

/**
 * Clean one-time session-load migration translating retired duplicate plugin IDs
 * (`tape`/`fold` -> `saturator`, `hall` -> `reverb`, `glue` -> `comp`, `transient` -> `mtrans`)
 * with parameter translation instead of silently dropping devices.
 */
export function migrateRetiredDevice(dev: Device): Device {
  if (!dev || dev.kind !== 'wclap' || !dev.pluginId) return dev;
  const p = dev.params;
  switch (dev.pluginId) {
    case 'space.rawchunks.tape': {
      const drive = clampMigrated(readMigratedNum(p, ['0', 'drive'], 0.35), 0, 1);
      const bias = clampMigrated(readMigratedNum(p, ['1', 'bias'], 0.15), -1, 1);
      const rawTone = readMigratedNum(p, ['2', 'tone', 'toneHz'], 11500);
      const tone =
        rawTone <= 1
          ? clampMigrated(rawTone, 0, 1)
          : clampMigrated((rawTone - 1200) / 16800, 0, 1);
      const bump = clampMigrated(readMigratedNum(p, ['bump', 'headBump'], 0.5), 0, 1);
      const flutter = clampMigrated(readMigratedNum(p, ['3', 'flutter', 'wowFlutter'], 0.25), 0, 1);
      const wet = clampMigrated(readMigratedNum(p, ['4', 'mix', 'wet'], 1), 0, 1);
      const outputDb = clampMigrated(readMigratedNum(p, ['5', 'output', 'outputDb'], 0), -18, 12);
      return {
        ...dev,
        kind: 'saturator',
        name: !dev.name || dev.name === 'Tape' ? 'Tape Saturator' : dev.name,
        pluginId: undefined,
        stateBase64: undefined,
        params: {
          mode: 'tape',
          drive,
          bias,
          tone,
          bump,
          flutter,
          wet,
          outputDb,
        },
      };
    }
    case 'space.rawchunks.fold': {
      const folds = clampMigrated(readMigratedNum(p, ['0', 'folds', 'drive'], 2.2), 1, 6);
      const drive = clampMigrated((folds - 1) / 5, 0, 1);
      const bias = clampMigrated(readMigratedNum(p, ['1', 'symmetry', 'bias'], 0), -1, 1);
      const subBlend = clampMigrated(readMigratedNum(p, ['2', 'sub', 'subBlend'], 0), 0, 1);
      const tiltDb = clampMigrated(readMigratedNum(p, ['3', 'tilt', 'tiltDb'], 0), -9, 9);
      const tone = clampMigrated(0.5 + tiltDb / 18, 0, 1);
      const wet = clampMigrated(readMigratedNum(p, ['4', 'mix', 'wet'], 0.75), 0, 1);
      const outputDb = clampMigrated(readMigratedNum(p, ['5', 'output', 'outputDb'], 0), -18, 12);
      return {
        ...dev,
        kind: 'saturator',
        name: !dev.name || dev.name === 'Fold' ? 'Wavefolder' : dev.name,
        pluginId: undefined,
        stateBase64: undefined,
        params: {
          mode: 'fold',
          drive,
          bias,
          folds,
          subBlend,
          tiltDb,
          tone,
          wet,
          outputDb,
        },
      };
    }
    case 'space.rawchunks.hall': {
      const decay = clampMigrated(readMigratedNum(p, ['0', 'decay'], 2.8), 0.1, 20);
      const size = clampMigrated(readMigratedNum(p, ['1', 'size'], 1), 0.2, 2);
      const rawDamp = readMigratedNum(p, ['2', 'damp', 'dampHz', 'damping'], 6800);
      const damping =
        rawDamp <= 1
          ? clampMigrated(rawDamp, 0, 1)
          : clampMigrated(1 - (rawDamp - 600) / 14000, 0, 1);
      const predelayMs = clampMigrated(
        readMigratedNum(p, ['3', 'predelayMs', 'preDelayMs', 'predelay'], 18),
        0,
        200,
      );
      const modDepth = clampMigrated(readMigratedNum(p, ['4', 'mod', 'modDepth'], 0.5), 0, 1);
      const density = clampMigrated(readMigratedNum(p, ['density'], 0.85), 0, 1);
      const wet = clampMigrated(readMigratedNum(p, ['5', 'mix', 'wet'], 0.35), 0, 1);
      return {
        ...dev,
        kind: 'reverb',
        name: !dev.name || dev.name === 'Hall' ? 'Hall Reverb' : dev.name,
        pluginId: undefined,
        stateBase64: undefined,
        params: {
          mode: 0,
          decay,
          size,
          damping,
          predelayMs,
          density,
          modDepth,
          wet,
        },
      };
    }
    case 'space.rawchunks.glue': {
      const threshold = clampMigrated(readMigratedNum(p, ['0', 'threshold', 'thresholdDb'], -14), -60, 0);
      const ratio = clampMigrated(readMigratedNum(p, ['1', 'ratio'], 4), 1, 20);
      const attackMs = clampMigrated(readMigratedNum(p, ['2', 'attack', 'attackMs'], 8), 0.1, 200);
      const releaseMs = clampMigrated(readMigratedNum(p, ['3', 'release', 'releaseMs'], 120), 10, 2000);
      const scHpfHz = clampMigrated(readMigratedNum(p, ['4', 'scHpfHz'], 80), 20, 500);
      const mix = clampMigrated(readMigratedNum(p, ['5', 'mix', 'wet'], 1), 0, 1);
      return {
        ...dev,
        kind: 'comp',
        name: !dev.name || dev.name === 'Glue' ? 'Bus Compressor' : dev.name,
        pluginId: undefined,
        stateBase64: undefined,
        params: {
          mode: 'bus',
          threshold,
          ratio,
          attackMs,
          releaseMs,
          scHpfHz,
          mix,
        },
      };
    }
    case 'space.rawchunks.transient': {
      const attack = clampMigrated(readMigratedNum(p, ['0', 'attack'], 0.25), -1, 1);
      const sustain = clampMigrated(readMigratedNum(p, ['1', 'sustain'], 0), -1, 1);
      const ceiling = clampMigrated(readMigratedNum(p, ['2', 'ceiling'], -0.5), -12, 0);
      const mix = clampMigrated(readMigratedNum(p, ['5', 'mix', 'wet'], 1), 0, 1);
      return {
        ...dev,
        kind: 'wclap',
        pluginId: MTRANS_PLUGIN_ID,
        name: !dev.name || dev.name === 'Transient' ? 'Multiband Transient' : dev.name,
        stateBase64: undefined,
        params: {
          '0': 220,
          '1': 3200,
          '2': attack,
          '3': sustain,
          '4': attack,
          '5': sustain,
          '6': attack,
          '7': sustain,
          '8': 0,
          '9': mix,
          '10': 1,
          '11': ceiling,
          '15': 1,
        },
      };
    }
    default:
      return dev;
  }
}

export function migrateRetiredDevices(devices?: readonly Device[]): { devices: Device[]; changed: boolean } {
  if (!Array.isArray(devices) || devices.length === 0) {
    return { devices: [], changed: false };
  }
  let changed = false;
  const out = devices.map((d) => {
    const migrated = migrateRetiredDevice(d);
    if (migrated !== d) changed = true;
    return migrated;
  });
  return { devices: out, changed };
}

export function migrateRetiredTrackDevices<
  TAuxBuses extends Record<number, string | { id?: string; devices?: Device[] }> = Record<number, string>,
>(
  tracks: readonly DAWTrack[],
  auxReturns?: AuxReturns,
  auxBuses?: TAuxBuses,
): { tracks: DAWTrack[]; auxReturns?: AuxReturns; auxBuses?: TAuxBuses; changed: boolean } {
  let changed = false;
  const nextTracks = tracks.map((t) => {
    const devRes = migrateRetiredDevices(t.devices);
    let clipsChanged = false;
    const nextClips = t.clips.map((c) => {
      if (!Array.isArray(c.devices) || c.devices.length === 0) return c;
      const cRes = migrateRetiredDevices(c.devices);
      if (!cRes.changed) return c;
      clipsChanged = true;
      return { ...c, devices: cRes.devices };
    });
    const frozenRes =
      t.frozen && Array.isArray(t.frozen.devices) && t.frozen.devices.length > 0
        ? migrateRetiredDevices(t.frozen.devices)
        : { devices: [], changed: false };
    if (!devRes.changed && !clipsChanged && !frozenRes.changed) return t;
    changed = true;
    return {
      ...t,
      ...(devRes.changed ? { devices: devRes.devices } : {}),
      ...(clipsChanged ? { clips: nextClips } : {}),
      ...(frozenRes.changed && t.frozen
        ? { frozen: { ...t.frozen, devices: frozenRes.devices } }
        : {}),
    };
  });

  let nextAux = auxReturns;
  if (auxReturns) {
    const resA = migrateRetiredDevices(auxReturns.a?.devices);
    const resB = migrateRetiredDevices(auxReturns.b?.devices);
    if (resA.changed || resB.changed) {
      changed = true;
      nextAux = {
        a: resA.changed ? { ...auxReturns.a, devices: resA.devices } : auxReturns.a,
        b: resB.changed ? { ...auxReturns.b, devices: resB.devices } : auxReturns.b,
      };
    }
  }

  let nextAuxBuses = auxBuses;
  if (auxBuses && typeof auxBuses === 'object') {
    let auxBusesChanged = false;
    const updatedBuses: Record<number, string | { id?: string; devices?: Device[] }> = { ...auxBuses };
    for (const [keyStr, entry] of Object.entries(auxBuses)) {
      if (entry && typeof entry === 'object' && Array.isArray(entry.devices) && entry.devices.length > 0) {
        const res = migrateRetiredDevices(entry.devices);
        if (res.changed) {
          auxBusesChanged = true;
          updatedBuses[Number(keyStr)] = { ...entry, devices: res.devices };
        }
      }
    }
    if (auxBusesChanged) {
      changed = true;
      nextAuxBuses = updatedBuses as TAuxBuses;
    }
  }

  return { tracks: nextTracks, auxReturns: nextAux, auxBuses: nextAuxBuses, changed };
}

let cachedShelf: PluginManifest[] | null = null;
const cachedShelfAssetDigests = new Map<ShelfAssetKey, string>();
let shelfInFlight: Promise<PluginManifest[]> | null = null;
const cachedAssetBytes = new Map<ShelfAssetKey, Uint8Array>();
const cachedAssetLoadedDigests = new Map<ShelfAssetKey, string>();
const assetInFlight = new Map<ShelfAssetKey, Promise<Uint8Array>>();
const wasmBytesCache = new Map<string, ArrayBuffer>();
const wasmModuleCache = new Map<string, WebAssembly.Module>();
const probeCache = new Map<string, WclapProbeResult>();

interface ShelfAssetEntry {
  path?: string;
  blake3?: string;
}

interface ShelfDocument {
  assets?: {
    hrir?: ShelfAssetEntry;
    amp?: ShelfAssetEntry;
    denoise?: ShelfAssetEntry;
  };
  plugins?: PluginManifest[];
}

function resolveParamSpec(
  params: readonly PluginParamSpec[],
  paramId: string | number,
): PluginParamSpec | undefined {
  const key = String(paramId);
  const num = Number(paramId);
  return params.find(
    (p) =>
      (p.key ?? String(p.id)) === key ||
      String(p.id) === key ||
      (Number.isFinite(num) && p.id === num),
  );
}

export async function fetchPluginShelf(url = SHELF_URL): Promise<PluginManifest[]> {
  if (url === SHELF_URL && cachedShelf) return cachedShelf;
  if (url === SHELF_URL && shelfInFlight) return shelfInFlight;
  const loader: Promise<PluginManifest[]> = (async (): Promise<PluginManifest[]> => {
    try {
      const res = await fetch(url);
      if (!res.ok) return [];
      const data = (await res.json()) as ShelfDocument;
      if (url === SHELF_URL && data.assets) {
        for (const assetKey of ['hrir', 'amp', 'denoise'] as const) {
          const hex = data.assets[assetKey]?.blake3?.trim().toLowerCase();
          if (hex && isValidBlake3Hex(hex)) {
            cachedShelfAssetDigests.set(assetKey, hex);
          }
        }
      }
      const resolved = Array.isArray(data.plugins)
        ? data.plugins
            .filter((p) => Boolean(p.moduleWasmUrl))
            .map((p) => ({
              ...p,
              isBuiltin: true,
              sidechain:
                p.sidechain ??
                p.hasSidechain ??
                (p.id === 'space.rawchunks.deess' ||
                  p.id === 'space.rawchunks.sculptor' ||
                  p.id === 'space.rawchunks.align' ||
                  p.id === 'space.rawchunks.phase' ||
                  p.id === 'space.rawchunks.vocoder'),
              moduleWasmUrl: p.moduleWasmUrl ? resolvePluginUrl(p.moduleWasmUrl) : p.moduleWasmUrl,
            }))
        : [];
      if (url === SHELF_URL && resolved.length > 0) {
        cachedShelf = resolved;
      }
      return resolved;
    } catch (err) {
      console.warn('[wclap] failed to fetch plugin shelf:', err);
      return [];
    }
  })();
  if (url === SHELF_URL) {
    shelfInFlight = loader;
    const clearShelfInFlight = () => {
      if (shelfInFlight === loader) {
        shelfInFlight = null;
      }
    };
    loader.then(clearShelfInFlight, clearShelfInFlight);
  }
  return loader;
}

export function clearAssetCache(assetKey?: ShelfAssetKey): void {
  if (assetKey) {
    cachedAssetBytes.delete(assetKey);
    cachedAssetLoadedDigests.delete(assetKey);
    assetInFlight.delete(assetKey);
    cachedShelfAssetDigests.delete(assetKey);
    return;
  }
  cachedAssetBytes.clear();
  cachedAssetLoadedDigests.clear();
  assetInFlight.clear();
  cachedShelfAssetDigests.clear();
}

export function clearHrirCache(): void {
  clearAssetCache('hrir');
}

export async function fetchShelfAssetDigest(
  assetKey: ShelfAssetKey,
  shelfUrl = SHELF_URL,
): Promise<string> {
  if (shelfUrl === SHELF_URL) {
    const hit = cachedShelfAssetDigests.get(assetKey);
    if (hit) return hit;
  }
  const res = await fetch(shelfUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch plugin shelf for ${assetKey} digest (${res.status})`);
  }
  const data = (await res.json()) as ShelfDocument;
  if (shelfUrl === SHELF_URL && data.assets) {
    for (const k of ['hrir', 'amp', 'denoise'] as const) {
      const hex = data.assets[k]?.blake3?.trim().toLowerCase();
      if (hex && isValidBlake3Hex(hex)) {
        cachedShelfAssetDigests.set(k, hex);
      }
    }
  }
  const digest = data.assets?.[assetKey]?.blake3?.trim().toLowerCase() ?? '';
  if (!isValidBlake3Hex(digest)) {
    throw new Error(`Shelf metadata is missing a valid 64-hex BLAKE3 digest for ${assetKey}`);
  }
  return digest;
}

export function fetchHrirDigest(shelfUrl = SHELF_URL): Promise<string> {
  return fetchShelfAssetDigest('hrir', shelfUrl);
}

/**
 * Fetches a verified binary DSP asset (`hrir.bin`, `amp.bin`, or `denoise.bin`), validates its
 * canonical 64-hex BLAKE3 digest fail-closed against `shelf.json`, and caches verified bytes in OPFS.
 */
export async function fetchShelfAssetBytes(
  assetKey: ShelfAssetKey,
  opts?: {
    url?: string;
    expectedBlake3?: string;
    shelfUrl?: string;
    engineSource?: BufferSource | URL | string;
    bypassMemoryCache?: boolean;
  },
): Promise<Uint8Array> {
  const defaultUrl = SHELF_ASSET_URLS[assetKey];
  const url = opts?.url ?? defaultUrl;
  const shelfUrl = opts?.shelfUrl ?? SHELF_URL;
  const expectedHex =
    opts?.expectedBlake3?.trim().toLowerCase() ?? (await fetchShelfAssetDigest(assetKey, shelfUrl));
  if (!isValidBlake3Hex(expectedHex)) {
    throw new Error(`Invalid 64-hex BLAKE3 digest for ${assetKey} dataset`);
  }

  if (
    !opts?.bypassMemoryCache &&
    url === defaultUrl &&
    cachedAssetBytes.has(assetKey) &&
    cachedAssetLoadedDigests.get(assetKey) === expectedHex
  ) {
    return cachedAssetBytes.get(assetKey)!.slice();
  }

  if (!opts?.bypassMemoryCache && url === defaultUrl && assetInFlight.has(assetKey)) {
    const shared = await assetInFlight.get(assetKey)!;
    return shared.slice();
  }

  const loadTask = (async (): Promise<Uint8Array> => {
    const opfsKey = `dsp:${assetKey}:${expectedHex}`;

    // 1. Attempt OPFS cache hit and verify BLAKE3 fail-closed before trusting cached bytes
    try {
      const hit = await opfsStore.get(opfsKey);
      if (hit.bytes && hit.bytes.byteLength > 0) {
        const cachedU8 = new Uint8Array(hit.bytes);
        const check = await verifyWclapBlake3(cachedU8, expectedHex, opts?.engineSource);
        if (check.ok) {
          if (url === defaultUrl) {
            cachedAssetBytes.set(assetKey, cachedU8.slice());
            cachedAssetLoadedDigests.set(assetKey, expectedHex);
          }
          return cachedU8;
        }
        console.warn(`[wclap] OPFS ${assetKey} cache digest mismatch; evicting stale entry`);
        void opfsStore.delete(opfsKey).catch((delErr) => {
          console.warn(`[wclap] failed to evict stale OPFS ${assetKey} entry:`, delErr);
        });
      }
    } catch (err) {
      console.warn(`[wclap] OPFS ${assetKey} cache read unavailable:`, err);
    }

    // 2. Fetch canonical binary asset & verify BLAKE3 fail-closed
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch ${assetKey} dataset (${res.status})`);
    }
    const raw = new Uint8Array(await res.arrayBuffer());
    if (raw.byteLength === 0) {
      throw new Error(`Asset dataset ${assetKey} is empty`);
    }
    const verify = await verifyWclapBlake3(raw, expectedHex, opts?.engineSource);
    if (!verify.ok) {
      throw new Error(
        `Asset ${assetKey} failed integrity verification (expected ${verify.expectedHex}, got ${verify.actualHex})`,
      );
    }

    // 3. Persist verified bytes into OPFS for zero-network future loads
    void opfsStore.put(opfsKey, raw, 'application/octet-stream').catch((putErr) => {
      console.warn(`[wclap] OPFS ${assetKey} cache write skipped:`, putErr);
    });

    if (url === defaultUrl) {
      cachedAssetBytes.set(assetKey, raw.slice());
      cachedAssetLoadedDigests.set(assetKey, expectedHex);
    }
    return raw;
  })();

  if (!opts?.bypassMemoryCache && url === defaultUrl) {
    assetInFlight.set(assetKey, loadTask);
    const clearInFlight = () => {
      if (assetInFlight.get(assetKey) === loadTask) {
        assetInFlight.delete(assetKey);
      }
    };
    loadTask.then(clearInFlight, clearInFlight);
  }

  const resolved = await loadTask;
  return resolved.slice();
}

export function fetchHrirBytes(opts?: {
  url?: string;
  expectedBlake3?: string;
  shelfUrl?: string;
  engineSource?: BufferSource | URL | string;
  bypassMemoryCache?: boolean;
}): Promise<Uint8Array> {
  return fetchShelfAssetBytes('hrir', opts);
}

export function fetchPluginWeightsBytes(
  pluginId: string,
  opts?: {
    url?: string;
    expectedBlake3?: string;
    shelfUrl?: string;
    engineSource?: BufferSource | URL | string;
    bypassMemoryCache?: boolean;
  },
): Promise<Uint8Array | null> {
  const assetKey = resolvePluginWeightAssetKey(pluginId);
  if (!assetKey) return Promise.resolve(null);
  return fetchShelfAssetBytes(assetKey, opts);
}

export async function fetchPluginWasmBytes(url: string): Promise<ArrayBuffer> {
  const resolvedUrl = resolvePluginUrl(url);
  const hit = wasmBytesCache.get(resolvedUrl);
  if (hit) return hit.slice(0);
  const res = await fetch(resolvedUrl);
  if (!res.ok) throw new Error('Plugin could not be loaded');
  const buf = await res.arrayBuffer();
  wasmBytesCache.set(resolvedUrl, buf);
  return buf.slice(0);
}

/**
 * Validate and introspect a user-uploaded local `.wclap` / `.wasm` plugin binary.
 * Verifies required reactor exports (zero shelf hash requirement for custom drops) and reads
 * descriptor, params, `clap.latency`, `clap.tail`, `clap.audio-ports`, `clap.note-ports`, and `clap.state`.
 */
export function stripWclapExtension(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.wclap')) return fileName.slice(0, -6);
  if (lower.endsWith('.wasm')) return fileName.slice(0, -5);
  return fileName;
}

export function slugifyLocalPluginId(baseName: string): string {
  const lower = baseName.toLowerCase();
  let slug = '';
  let prevDash = false;
  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    const isAlnum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlnum) {
      slug += lower[i];
      prevDash = false;
    } else if (!prevDash) {
      slug += '-';
      prevDash = true;
    }
  }
  const trimmed = slug.startsWith('-') ? slug.slice(1) : slug;
  const clean = trimmed.endsWith('-') ? trimmed.slice(0, -1) : trimmed;
  return `local.${clean || 'plugin'}`;
}

export async function inspectLocalWclapFile(file: File): Promise<PluginManifest> {
  const bytes = await file.arrayBuffer();
  const mod = await WebAssembly.compile(bytes);
  const compat = checkWclapBridgeCompat(mod);
  if (!compat.compatible) {
    throw new Error('Selected file is not a compatible audio plugin');
  }

  const baseName = stripWclapExtension(file.name);
  let probe: WclapProbeResult | null = null;
  try {
    probe = await probeWclapModule(mod);
  } catch (err) {
    console.warn('[wclap] local plugin probe fell back to manifest defaults:', err);
    probe = null;
  }

  const probeWebviewHtml =
    typeof probe?.webviewHtml === 'string' && probe.webviewHtml.trim().length > 0
      ? probe.webviewHtml
      : undefined;
  const probeWebviewUrl =
    typeof probe?.webviewUri === 'string' && isAllowedWebviewUrl(probe.webviewUri)
      ? probe.webviewUri.trim()
      : undefined;
  const hasRealWebview = Boolean(
    probe?.capabilities.webview && (probeWebviewHtml || probeWebviewUrl),
  );

  return {
    id: probe?.id || slugifyLocalPluginId(baseName),
    name: probe?.name || baseName,
    vendor: probe?.vendor || 'Local Plugin',
    license: 'User Binary',
    category: probe?.capabilities.isInstrument ? 'instrument' : 'custom',
    format: 'wclap',
    isBuiltin: false,
    latencySamples: probe?.latencySamples ?? 0,
    tailSamples: probe?.tailSamples ?? 0,
    sidechain: probe?.sidechain ?? false,
    summary:
      probe?.description && probe.description.length <= 44
        ? probe.description
        : `Custom audio plugin (${(bytes.byteLength / 1024).toFixed(1)} KB)`,
    wasmBytes: bytes,
    uiMode: hasRealWebview ? 'webview' : 'offscreen-canvas',
    ...(probeWebviewHtml ? { webviewHtml: probeWebviewHtml } : {}),
    ...(probeWebviewUrl ? { uiUrl: probeWebviewUrl } : {}),
    uiKind: 'generic',
    params: probe?.params ?? [],
    capabilities: {
      ...(probe?.capabilities ?? { ...DEFAULT_CAPABILITIES }),
      webview: hasRealWebview,
    },
    notePorts: probe?.notePorts ?? { ...EMPTY_NOTE_PORTS },
  };
}

export class WclapHost {
  private readonly instances = new Map<string, PluginInstance>();
  private readonly instanceModules = new Map<string, WebAssembly.Module | ArrayBuffer>();
  private readonly pendingInstantiations = new Map<string, Promise<PluginInstance | null>>();
  private readonly pendingTrackMounts = new Map<string, Set<string>>();
  private readonly pendingTrackNotes = new Map<string, ClapNoteEventPayload[]>();
  private readonly instanceGenerations = new Map<string, number>();
  private readonly hostManagedIds = new Set<string>();
  private uiWorker: Worker | null = null;
  private mountedCanvases = new Set<string>();
  private transferredCanvases = new WeakMap<HTMLCanvasElement, string>();
  private pendingUnmounts = new Map<string, ReturnType<typeof setTimeout>>();
  private unsubTelemetry: (() => void) | null = null;
  private telemetryListeners = new Map<string, Set<(snap: PluginTelemetrySnapshot) => void>>();

  subscribeInstanceTelemetry(
    instanceId: string,
    listener: (snap: PluginTelemetrySnapshot) => void,
  ): () => void {
    let set = this.telemetryListeners.get(instanceId);
    if (!set) {
      set = new Set();
      this.telemetryListeners.set(instanceId, set);
    }
    set.add(listener);
    this.ensureTelemetryBridge();
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.telemetryListeners.delete(instanceId);
      }
    };
  }

  private ensureUiWorker(): Worker | null {
    if (this.uiWorker) return this.uiWorker;
    if (typeof Worker === 'undefined') return null;
    try {
      this.uiWorker = new Worker(new URL('./plugins.ts', import.meta.url), { type: 'module' });
      return this.uiWorker;
    } catch (err) {
      console.warn('[wclap] plugin UI worker unavailable:', err);
      return null;
    }
  }

  private ensureTelemetryBridge(): void {
    if (this.unsubTelemetry) return;
    this.unsubTelemetry = dspHost.subscribePluginTelemetry((meters) => {
      const hasListeners = this.telemetryListeners.size > 0;
      const hasCanvas = Boolean(this.uiWorker && this.mountedCanvases.size > 0);
      if (!hasCanvas && !hasListeners) return;
      for (const inst of this.instances.values()) {
        const isMounted = hasCanvas && this.mountedCanvases.has(inst.instanceId);
        const listeners = this.telemetryListeners.get(inst.instanceId);
        if (!isMounted && (!listeners || listeners.size === 0)) continue;
        const key = dspHost.getExternalSlotKey(inst.trackId, inst.slotId);
        const m = key
          ? (meters[key] as PluginTelemetrySnapshot | undefined)
          : undefined;
        if (!m) continue;
        const telemetryParams: Record<string, number> = {};
        let hasTelemetryParams = false;
        if (m.params) {
          for (const [pk, pv] of Object.entries(m.params)) {
            if (Number.isFinite(pv)) {
              inst.params.set(pk, pv);
              telemetryParams[pk] = pv;
              hasTelemetryParams = true;
            }
          }
        }
        if (typeof m.detectedHz === 'number' && Number.isFinite(m.detectedHz)) {
          inst.params.set('2', m.detectedHz);
          telemetryParams['2'] = m.detectedHz;
          hasTelemetryParams = true;
        }
        if (typeof m.cents === 'number' && Number.isFinite(m.cents)) {
          inst.params.set('3', m.cents);
          telemetryParams['3'] = m.cents;
          hasTelemetryParams = true;
        }
        if (typeof m.confidence === 'number' && Number.isFinite(m.confidence)) {
          inst.params.set('4', m.confidence);
          telemetryParams['4'] = m.confidence;
          hasTelemetryParams = true;
        }
        const strobeVal =
          typeof m.strobe === 'number' && Number.isFinite(m.strobe)
            ? m.strobe
            : typeof m.params?.['5'] === 'number' && Number.isFinite(m.params['5'])
              ? m.params['5']
              : undefined;
        if (strobeVal !== undefined) {
          inst.params.set('5', strobeVal);
          telemetryParams['5'] = strobeVal;
          hasTelemetryParams = true;
        }
        // Live GR readback for De-Ess (pid=7)
        let grDb = Number.isFinite(m.grDb) ? m.grDb : 0;
        if (inst.manifest.id === 'space.rawchunks.deess' && Number.isFinite(m.params?.['7'])) {
          grDb = m.params!['7'];
        }

        // Normalize 32-band Sculptor ERB carving deltas (Float32Array or readonly params 100..131)
        const rawErb: unknown = m.erbDelta;
        let erbDelta: number[] | undefined;
        if (Array.isArray(rawErb) && rawErb.length > 0) {
          erbDelta = rawErb as number[];
        } else if (rawErb instanceof Float32Array && rawErb.length > 0) {
          erbDelta = Array.from(rawErb);
        } else if (inst.manifest.id === SCULPTOR_PLUGIN_ID && m.params) {
          let hasAny = false;
          const bands = new Array<number>(32).fill(0);
          for (let b = 0; b < 32; b++) {
            const val = m.params[String(100 + b)];
            if (typeof val === 'number' && Number.isFinite(val)) {
              bands[b] = val;
              hasAny = true;
            }
          }
          if (hasAny) erbDelta = bands;
        }

        // Normalize 24-band Vocoder live envelope telemetry (Float32Array or readonly params 100..123)
        const rawVocBands: unknown = m.vocoderBands;
        let vocoderBands: number[] | undefined;
        if (Array.isArray(rawVocBands) && rawVocBands.length > 0) {
          vocoderBands = rawVocBands as number[];
        } else if (rawVocBands instanceof Float32Array && rawVocBands.length > 0) {
          vocoderBands = Array.from(rawVocBands);
        } else if (inst.manifest.id === VOCODER_PLUGIN_ID && m.params) {
          let hasAny = false;
          const bands = new Array<number>(24).fill(0);
          for (let b = 0; b < 24; b++) {
            const val = m.params[String(100 + b)];
            if (typeof val === 'number' && Number.isFinite(val)) {
              bands[b] = val;
              hasAny = true;
            }
          }
          if (hasAny) vocoderBands = bands;
        }

        const snapshot: PluginTelemetrySnapshot = {
          inPeak: m.inPeak,
          outPeak: m.outPeak,
          grDb,
          bypassed: m.bypassed,
          ...(typeof m.cpuPct === 'number' && Number.isFinite(m.cpuPct) ? { cpuPct: m.cpuPct } : {}),
          ...(hasTelemetryParams ? { params: telemetryParams } : {}),
          ...(m.detectedHz !== undefined ? { detectedHz: m.detectedHz } : {}),
          ...(m.cents !== undefined ? { cents: m.cents } : {}),
          ...(m.confidence !== undefined ? { confidence: m.confidence } : {}),
          ...(strobeVal !== undefined ? { strobe: strobeVal } : {}),
          ...(erbDelta ? { erbDelta } : {}),
          ...(vocoderBands ? { vocoderBands } : {}),
        };
        inst.telemetry = snapshot;

        if (listeners) {
          for (const cb of listeners) {
            try {
              cb(snapshot);
            } catch (err) {
              console.warn('[wclap] telemetry listener error:', err);
            }
          }
        }

        if (isMounted && this.uiWorker) {
          if (hasTelemetryParams) {
            this.uiWorker.postMessage({
              type: 'refresh',
              instanceId: inst.instanceId,
              params: telemetryParams,
            });
          }
          this.uiWorker.postMessage({
            type: 'telemetry',
            instanceId: inst.instanceId,
            inPeak: snapshot.inPeak,
            outPeak: snapshot.outPeak,
            grDb: snapshot.grDb,
            bypassed: snapshot.bypassed,
            ...(hasTelemetryParams ? { params: telemetryParams } : {}),
            ...(snapshot.detectedHz !== undefined ? { detectedHz: snapshot.detectedHz } : {}),
            ...(snapshot.cents !== undefined ? { cents: snapshot.cents } : {}),
            ...(snapshot.confidence !== undefined ? { confidence: snapshot.confidence } : {}),
            ...(snapshot.strobe !== undefined ? { strobe: snapshot.strobe } : {}),
            ...(snapshot.erbDelta ? { erbDelta: snapshot.erbDelta } : {}),
            ...(snapshot.vocoderBands ? { vocoderBands: snapshot.vocoderBands } : {}),
          });
        }
      }
    });
  }

  async instantiate(
    manifest: PluginManifest,
    trackId: string,
    slotId: string,
    initialParams?: Record<string, number>,
    stateBase64?: string,
    opts?: {
      index?: number;
      targetHost?: ExtendedDspHostBridge & { isReady?: boolean; init?: () => Promise<void> };
    },
  ): Promise<PluginInstance> {
    const instanceId = slotId;
    const cacheKey = manifest.moduleWasmUrl || manifest.id;
    const wasmBytes = manifest.wasmBytes
      ? manifest.wasmBytes.slice(0)
      : manifest.moduleWasmUrl
        ? await fetchPluginWasmBytes(manifest.moduleWasmUrl)
        : null;

    if (!wasmBytes) {
      throw new Error(`Plugin "${manifest.name}" could not be loaded`);
    }

    // Fail-closed 64-hex BLAKE3 integrity verification for built-in shelf plugins
    let verifiedBlake3: string | undefined;
    if (manifest.blake3) {
      const check = await verifyWclapBlake3(wasmBytes, manifest.blake3);
      if (!check.ok) {
        console.debug(
          `[wclap] integrity mismatch for ${manifest.id}: expected ${check.expectedHex}, got ${check.actualHex}`,
        );
        throw new Error(`Plugin "${manifest.name}" failed integrity verification`);
      }
      verifiedBlake3 = check.actualHex;
    }

    const targetHost = opts?.targetHost ?? (dspHost as unknown as ExtendedDspHostBridge & { isReady?: boolean; init?: () => Promise<void> });
    if (!targetHost.isReady && typeof targetHost.init === 'function') {
      await targetHost.init();
    }

    // Pre-compile WebAssembly.Module off the audio thread so the AudioWorklet never stalls
    let wasmModule = manifest.moduleWasmUrl ? wasmModuleCache.get(manifest.moduleWasmUrl) : undefined;
    if (!wasmModule) {
      try {
        wasmModule = await WebAssembly.compile(wasmBytes);
        if (manifest.moduleWasmUrl) {
          wasmModuleCache.set(manifest.moduleWasmUrl, wasmModule);
        }
      } catch (err) {
        console.warn(`[wclap] off-thread compile skipped for ${manifest.id}:`, err);
        wasmModule = undefined;
      }
    }

    // Introspect CLAP 1.2.11 extensions (`clap.params`, `clap.latency`, `clap.tail`, `clap.audio-ports`, `clap.note-ports`, `clap.state`)
    let probe = manifest.moduleWasmUrl ? probeCache.get(cacheKey) : undefined;
    if (!probe && wasmModule) {
      try {
        probe = await probeWclapModule(wasmModule);
        if (manifest.moduleWasmUrl) {
          probeCache.set(cacheKey, probe);
        }
      } catch (err) {
        console.warn(`[wclap] C-ABI probe failed for ${manifest.id}:`, err);
        probe = undefined;
      }
    }

    const capabilities: ClapCapabilities =
      probe?.capabilities ?? manifest.capabilities ?? { ...DEFAULT_CAPABILITIES };
    const notePorts: ClapNotePortsMeta =
      probe?.notePorts ?? manifest.notePorts ?? { inputs: [], outputs: [] };

    // Load OPFS-cached, BLAKE3-verified HRIR dataset fail-closed for spatial plugins exposing `load_hrir`
    const needsHrir =
      manifest.id === ORBIT_PLUGIN_ID ||
      manifest.uiKind === 'space' ||
      Boolean(probe?.hasLoadHrir);
    let hrirBytes: Uint8Array | undefined;
    if (needsHrir) {
      hrirBytes = await fetchHrirBytes();
    }

    // Load OPFS-cached, BLAKE3-verified neural weights fail-closed for amp/denoise plugins exposing `load_weights`
    const weightAssetKey = resolvePluginWeightAssetKey(manifest.id);
    const needsWeights = Boolean(weightAssetKey || probe?.hasLoadWeights);
    let weightsBytes: Uint8Array | undefined;
    if (weightAssetKey) {
      weightsBytes = await fetchShelfAssetBytes(weightAssetKey);
    }

    // If a binary `stateBase64` snapshot is provided, decode exact restored parameter values via clap.state.load
    let restoredFromState: Record<string, number> | null = null;
    if (stateBase64 && capabilities.state) {
      try {
        restoredFromState = await deserializeWclapState(wasmModule ?? wasmBytes, stateBase64);
      } catch (err) {
        console.warn(`[wclap] failed to deserialize stateBase64 for ${manifest.id}:`, err);
        restoredFromState = null;
      }
    }

    const baseParamList =
      manifest.params.length > 0 ? manifest.params : (probe?.params ?? []);

    const params = new Map<string, number>();
    const numericDefaults: Record<number, number> = {};
    for (const p of baseParamList) {
      const key = p.key ?? String(p.id);
      const idKey = String(p.id);
      const val =
        restoredFromState?.[key] ??
        restoredFromState?.[idKey] ??
        initialParams?.[key] ??
        initialParams?.[idKey] ??
        p.defaultValue ??
        p.default ??
        p.min;
      params.set(key, val);
      if (!p.readonly) {
        numericDefaults[p.id] = val;
      }
    }

    const hostBridge = targetHost;
    if (hrirBytes && typeof hostBridge.loadHrir === 'function') {
      await hostBridge.loadHrir(hrirBytes);
    }
    if (weightsBytes && typeof hostBridge.loadWeights === 'function') {
      await hostBridge.loadWeights(manifest.id, weightsBytes);
    }
    const ack = await hostBridge.attachExternalPlugin(trackId, slotId, {
      pluginId: manifest.id,
      format: 'wclap',
      ...(wasmModule ? { wasmModule } : { wasmBytes }),
      ...(hrirBytes ? { hrirBytes: hrirBytes.slice() } : {}),
      ...(weightsBytes ? { weightsBytes: weightsBytes.slice() } : {}),
      ...(opts?.index !== undefined ? { index: opts.index } : {}),
      params: numericDefaults,
      ...(stateBase64 ? { stateBase64 } : {}),
      notePorts,
      capabilities,
    });
    if (needsHrir && ack.mode === 'clap-c-abi' && ack.hrirLoaded === false) {
      throw new Error('Spatial HRIR dataset failed to load into audio plugin');
    }
    if (needsWeights && ack.mode === 'clap-c-abi' && ack.weightsLoaded === false) {
      throw new Error(`Neural weight asset failed to load into ${manifest.name}`);
    }

    const resolvedCapabilities: ClapCapabilities = ack.capabilities ?? capabilities;
    const resolvedNotePorts: ClapNotePortsMeta = ack.notePorts ?? notePorts;

    const resolvedParams: PluginParamSpec[] =
      baseParamList.length > 0
        ? baseParamList
        : (ack.params ?? []).map((p) => {
            const flags = p.flags ?? CLAP_PARAM_IS_AUTOMATABLE;
            const isReadonly = (flags & CLAP_PARAM_IS_READONLY) !== 0;
            const isStepped = (flags & CLAP_PARAM_IS_STEPPED) !== 0;
            return {
              id: p.id,
              key: String(p.id),
              name: p.name,
              min: p.min,
              max: p.max,
              default: p.default,
              defaultValue: p.default,
              flags,
              ...(isReadonly ? { readonly: true } : {}),
              ...(isStepped ? { stepped: true, step: 1 } : {}),
            };
          });

    const latencySamples =
      ack.latencySamples ?? probe?.latencySamples ?? manifest.latencySamples ?? 0;
    const tailSamples = ack.tailSamples ?? probe?.tailSamples ?? manifest.tailSamples ?? 0;
    const sidechain =
      probe?.sidechain ?? resolvedCapabilities.sidechain ?? manifest.sidechain ?? false;

    let resolvedWebviewHtml =
      (typeof manifest.webviewHtml === 'string' && manifest.webviewHtml.trim().length > 0
        ? manifest.webviewHtml
        : undefined) ??
      (typeof probe?.webviewHtml === 'string' && probe.webviewHtml.trim().length > 0
        ? probe.webviewHtml
        : undefined);
    const resolvedUiUrl =
      (typeof manifest.uiUrl === 'string' && isAllowedWebviewUrl(manifest.uiUrl)
        ? manifest.uiUrl.trim()
        : undefined) ??
      (typeof probe?.webviewUri === 'string' && isAllowedWebviewUrl(probe.webviewUri)
        ? probe.webviewUri.trim()
        : undefined) ??
      (typeof ack.webviewUri === 'string' && isAllowedWebviewUrl(ack.webviewUri)
        ? ack.webviewUri.trim()
        : undefined);

    if (
      !resolvedWebviewHtml &&
      !resolvedUiUrl &&
      typeof ack.webviewUri === 'string' &&
      isRelativeWebviewPath(ack.webviewUri) &&
      typeof hostBridge.requestWclapWebviewResource === 'function'
    ) {
      const resource = await hostBridge
        .requestWclapWebviewResource(trackId, slotId, ack.webviewUri.trim())
        .catch(() => null);
      if (
        resource?.ok &&
        resource.data &&
        resource.data.byteLength > 0 &&
        (!resource.mediaType || resource.mediaType.toLowerCase().includes('html'))
      ) {
        const decoded = new TextDecoder('utf-8').decode(new Uint8Array(resource.data));
        if (decoded.trim().length > 0) {
          resolvedWebviewHtml = decoded;
        }
      }
    }

    const hasResolvedWebview = Boolean(resolvedWebviewHtml || resolvedUiUrl);

    const resolvedManifest: PluginManifest = {
      ...manifest,
      name: ack.name || probe?.name || manifest.name,
      vendor: ack.vendor || probe?.vendor || manifest.vendor,
      latencySamples,
      tailSamples,
      sidechain,
      uiMode: hasResolvedWebview ? 'webview' : 'offscreen-canvas',
      ...(resolvedWebviewHtml ? { webviewHtml: resolvedWebviewHtml } : {}),
      ...(resolvedUiUrl ? { uiUrl: resolvedUiUrl } : {}),
      params: resolvedParams,
      capabilities: {
        ...resolvedCapabilities,
        tail: resolvedCapabilities.tail ?? tailSamples > 0,
        sidechain,
        webview: hasResolvedWebview,
      },
      notePorts: resolvedNotePorts,
    };

    for (const p of resolvedManifest.params) {
      const key = p.key ?? String(p.id);
      const idKey = String(p.id);
      if (!params.has(key)) {
        params.set(
          key,
          restoredFromState?.[key] ??
            restoredFromState?.[idKey] ??
            initialParams?.[key] ??
            initialParams?.[idKey] ??
            p.defaultValue ??
            p.default ??
            p.min,
        );
      }
    }

    const inst: PluginInstance = {
      instanceId,
      trackId,
      slotId,
      manifest: resolvedManifest,
      params,
      latencySamples,
      tailSamples,
      sidechain,
      ...(verifiedBlake3 ? { blake3: verifiedBlake3 } : {}),
      capabilities: resolvedManifest.capabilities!,
      notePorts: resolvedNotePorts,
      ...(stateBase64 ? { stateBase64 } : {}),
      ready: true,
    };

    this.instances.set(instanceId, inst);
    this.instanceModules.set(instanceId, wasmModule ?? wasmBytes.slice(0));
    this.ensureTelemetryBridge();
    this.flushPendingTrackNotes(trackId, instanceId);
    return inst;
  }

  /**
   * Look up the cached binary `clap.state` base64 snapshot for a live plugin device if present.
   */
  getInstanceState(deviceId: string): string | undefined {
    const direct = this.instances.get(deviceId);
    if (direct?.stateBase64) return direct.stateBase64;
    for (const inst of this.instances.values()) {
      if (inst.slotId === deviceId && inst.stateBase64) return inst.stateBase64;
    }
    return undefined;
  }

  /**
   * Serialize the active plugin instance's binary state via `clap.state.save` into a base64 snapshot.
   */
  async saveStateBase64(instanceId: string): Promise<string | null> {
    const inst = this.instances.get(instanceId);
    if (!inst || !inst.capabilities.state) return null;

    const hostBridge = dspHost as unknown as ExtendedDspHostBridge;
    if (typeof hostBridge.saveExternalState === 'function') {
      const liveState = await hostBridge.saveExternalState(inst.trackId, inst.slotId);
      if (liveState) {
        inst.stateBase64 = liveState;
        return liveState;
      }
    }

    const mod = this.instanceModules.get(instanceId);
    if (!mod) return null;

    const paramObj: Record<string, number> = {};
    for (const [k, v] of inst.params.entries()) {
      const spec = resolveParamSpec(inst.manifest.params, k);
      paramObj[spec ? String(spec.id) : k] = v;
    }
    const encoded = await serializeWclapState(mod, paramObj);
    if (encoded) {
      inst.stateBase64 = encoded;
    }
    return encoded;
  }

  /**
   * Restore a binary `stateBase64` snapshot into an active plugin instance via `clap.state.load`
   * and sync restored parameters into the real-time AudioWorklet and UI canvas worker.
   */
  async loadStateBase64(
    instanceId: string,
    stateBase64: string,
  ): Promise<Record<string, number> | null> {
    const inst = this.instances.get(instanceId);
    if (!inst || !inst.capabilities.state || !stateBase64) return null;

    let restored: Record<string, number> | null = null;
    const hostBridge = dspHost as unknown as ExtendedDspHostBridge;
    if (typeof hostBridge.loadExternalState === 'function') {
      restored = await hostBridge.loadExternalState(inst.trackId, inst.slotId, stateBase64);
    }

    if (!restored) {
      const mod = this.instanceModules.get(instanceId);
      if (!mod) return null;
      restored = await deserializeWclapState(mod, stateBase64);
    }

    if (!restored) return null;
    inst.stateBase64 = stateBase64;
    const mappedRestored: Record<string, number> = {};
    for (const [k, v] of Object.entries(restored)) {
      if (!Number.isFinite(v)) continue;
      const spec = resolveParamSpec(inst.manifest.params, k);
      const canonicalKey = spec ? (spec.key ?? String(spec.id)) : k;
      mappedRestored[canonicalKey] = v;
      this.setParam(instanceId, canonicalKey, v);
    }
    return mappedRestored;
  }

  /**
   * Merges a tagged `"RCST"` binary chunk (`NAM2`, `CAB1`, `REF1`, `ORB1`, `DFN3`) into an active
   * plugin instance's state and loads it atomically into the live AudioWorklet via `clap.state.load`.
   */
  async setStateChunk(
    instanceId: string,
    tag: RcstChunkTag,
    payload: Uint8Array,
  ): Promise<string | null> {
    const inst = this.instances.get(instanceId);
    if (!inst || !inst.capabilities.state) return null;
    const baseB64 = (await this.saveStateBase64(instanceId)) ?? inst.stateBase64;
    let baseBytes: Uint8Array;
    if (baseB64) {
      try {
        baseBytes = base64ToBytes(baseB64);
      } catch (err) {
        console.warn('[wclap] failed to decode existing stateBase64 during chunk merge:', err);
        baseBytes = encodeRcstState(Object.fromEntries(inst.params.entries()));
      }
    } else {
      baseBytes = encodeRcstState(Object.fromEntries(inst.params.entries()));
    }
    const merged = upsertRcstChunk(baseBytes, tag, payload);
    const nextB64 = bytesToBase64(merged);
    await this.loadStateBase64(instanceId, nextB64);
    inst.stateBase64 = nextB64;
    return nextB64;
  }

  async loadNamCapture(instanceId: string, namJsonOrBinary: string | Uint8Array): Promise<string | null> {
    const chunk = encodeNam2Chunk(namJsonOrBinary);
    return this.setStateChunk(instanceId, chunk.tag, chunk.payload);
  }

  async loadCabIr(instanceId: string, tapsOrWav: Float32Array | Uint8Array): Promise<string | null> {
    const chunk = encodeCab1Chunk(tapsOrWav);
    return this.setStateChunk(instanceId, chunk.tag, chunk.payload);
  }

  async setBalanceReferenceCurve(instanceId: string, erbCurveDb: ArrayLike<number>): Promise<string | null> {
    const chunk = encodeRef1Chunk(erbCurveDb);
    return this.setStateChunk(instanceId, chunk.tag, chunk.payload);
  }

  async setOrbitKeyframes(
    instanceId: string,
    keyframes: ReadonlyArray<OrbitTrajectoryKeyframe>,
  ): Promise<string | null> {
    const chunk = encodeOrb1Chunk(keyframes);
    return this.setStateChunk(instanceId, chunk.tag, chunk.payload);
  }

  getTrackInstrumentInstances(trackId: string): PluginInstance[] {
    const out: PluginInstance[] = [];
    for (const inst of this.instances.values()) {
      if (inst.trackId === trackId && this.canReceiveNotes(inst.instanceId)) {
        out.push(inst);
      }
    }
    return out;
  }

  private enqueuePendingTrackNote(trackId: string, ev: ClapNoteEventPayload): void {
    let queue = this.pendingTrackNotes.get(trackId);
    if (!queue) {
      queue = [];
      this.pendingTrackNotes.set(trackId, queue);
    }
    if (queue.length >= 64) queue.shift();
    queue.push(ev);
  }

  private flushPendingTrackNotes(trackId: string, instanceId: string): void {
    if (!this.canReceiveNotes(instanceId)) return;
    const queue = this.pendingTrackNotes.get(trackId);
    if (!queue || queue.length === 0) return;
    this.pendingTrackNotes.delete(trackId);
    for (const ev of queue) {
      this.dispatchNoteEvent(instanceId, ev);
    }
  }

  sendTrackNoteOn(
    trackId: string,
    key: number,
    velocity = 0.85,
    channel = 0,
    noteId = -1,
  ): number {
    let sent = 0;
    for (const inst of this.instances.values()) {
      if (inst.trackId === trackId && this.canReceiveNotes(inst.instanceId)) {
        if (this.sendNoteOn(inst.instanceId, key, velocity, channel, noteId)) sent += 1;
      }
    }
    if (sent === 0 && (this.pendingTrackMounts.get(trackId)?.size ?? 0) > 0) {
      this.enqueuePendingTrackNote(trackId, {
        type: 'noteOn',
        key: Math.max(0, Math.min(127, Math.round(key))),
        velocity: Math.max(0, Math.min(1, velocity)),
        channel,
        noteId,
        portIndex: 0,
      });
      return 1;
    }
    return sent;
  }

  sendTrackNoteOff(
    trackId: string,
    key: number,
    velocity = 0,
    channel = 0,
    noteId = -1,
  ): number {
    let sent = 0;
    for (const inst of this.instances.values()) {
      if (inst.trackId === trackId && this.canReceiveNotes(inst.instanceId)) {
        if (this.sendNoteOff(inst.instanceId, key, velocity, channel, noteId)) sent += 1;
      }
    }
    if (sent === 0 && (this.pendingTrackMounts.get(trackId)?.size ?? 0) > 0) {
      this.enqueuePendingTrackNote(trackId, {
        type: 'noteOff',
        key: Math.max(0, Math.min(127, Math.round(key))),
        velocity: Math.max(0, Math.min(1, velocity)),
        channel,
        noteId,
        portIndex: 0,
      });
      return 1;
    }
    return sent;
  }

  sendTrackNoteExpression(
    trackId: string,
    expressionId: number,
    value: number,
    key = -1,
    channel = 0,
    noteId = -1,
  ): number {
    let sent = 0;
    for (const inst of this.instances.values()) {
      if (inst.trackId === trackId && this.canReceiveNotes(inst.instanceId)) {
        if (this.sendNoteExpression(inst.instanceId, expressionId, value, key, channel, noteId)) {
          sent += 1;
        }
      }
    }
    return sent;
  }

  getCapabilities(instanceId: string): ClapCapabilities | undefined {
    return this.instances.get(instanceId)?.capabilities;
  }

  getNotePorts(instanceId: string): ClapNotePortsMeta | undefined {
    return this.instances.get(instanceId)?.notePorts;
  }

  canReceiveNotes(instanceId: string): boolean {
    const inst = this.instances.get(instanceId);
    if (!inst) return false;
    return inst.capabilities.notePorts && inst.notePorts.inputs.length > 0;
  }

  sendNoteOn(
    instanceId: string,
    key: number,
    velocity = 0.85,
    channel = 0,
    noteId = -1,
    portIndex = 0,
  ): boolean {
    return this.dispatchNoteEvent(instanceId, {
      type: 'noteOn',
      key: Math.max(0, Math.min(127, Math.round(key))),
      velocity: Math.max(0, Math.min(1, velocity)),
      channel,
      noteId,
      portIndex,
    });
  }

  sendNoteOff(
    instanceId: string,
    key: number,
    velocity = 0,
    channel = 0,
    noteId = -1,
    portIndex = 0,
  ): boolean {
    return this.dispatchNoteEvent(instanceId, {
      type: 'noteOff',
      key: Math.max(0, Math.min(127, Math.round(key))),
      velocity: Math.max(0, Math.min(1, velocity)),
      channel,
      noteId,
      portIndex,
    });
  }

  sendNoteChoke(
    instanceId: string,
    key: number,
    channel = 0,
    noteId = -1,
    portIndex = 0,
  ): boolean {
    return this.dispatchNoteEvent(instanceId, {
      type: 'noteChoke',
      key: Math.max(0, Math.min(127, Math.round(key))),
      channel,
      noteId,
      portIndex,
    });
  }

  sendNoteExpression(
    instanceId: string,
    expressionId: number,
    value: number,
    key = -1,
    channel = 0,
    noteId = -1,
    portIndex = 0,
  ): boolean {
    if (!Number.isFinite(value)) return false;
    return this.dispatchNoteEvent(instanceId, {
      type: 'noteExpression',
      expressionId,
      value,
      key,
      channel,
      noteId,
      portIndex,
    });
  }

  private dispatchNoteEvent(instanceId: string, ev: ClapNoteEventPayload): boolean {
    const inst = this.instances.get(instanceId);
    if (!inst || !this.canReceiveNotes(instanceId)) return false;
    const hostBridge = dspHost as unknown as ExtendedDspHostBridge;
    if (typeof hostBridge.sendExternalNote === 'function') {
      hostBridge.sendExternalNote(inst.trackId, inst.slotId, ev);
      return true;
    }
    return false;
  }

  mountUiCanvas(instanceId: string, canvas: HTMLCanvasElement, dpr = 1): () => void {
    const inst = this.instances.get(instanceId);
    if (!inst) return () => {};

    const worker = this.ensureUiWorker();
    if (!worker || typeof canvas.transferControlToOffscreen !== 'function') {
      return () => {};
    }

    const pendingTimer = this.pendingUnmounts.get(instanceId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingUnmounts.delete(instanceId);
    }

    const paramObj: Record<string, number> = {};
    for (const [k, v] of inst.params.entries()) paramObj[k] = v;
    const safeDpr = Math.max(1, Math.min(2, dpr));
    const palette = readThemePalette();

    if (this.transferredCanvases.get(canvas) === instanceId) {
      this.mountedCanvases.add(instanceId);
      worker.postMessage({
        type: 'refresh',
        instanceId,
        uiKind: inst.manifest.uiKind ?? 'generic',
        name: inst.manifest.name,
        params: paramObj,
        palette,
      });
    } else {
      const cssW = Math.max(260, Math.round(canvas.clientWidth || canvas.width || 560));
      const cssH = Math.max(76, Math.round(canvas.clientHeight || canvas.height || 96));
      let offscreen: OffscreenCanvas;
      try {
        canvas.width = Math.round(cssW * safeDpr);
        canvas.height = Math.round(cssH * safeDpr);
        offscreen = canvas.transferControlToOffscreen();
      } catch (err) {
        console.warn('[wclap] OffscreenCanvas transfer unavailable:', err);
        return () => {};
      }
      this.transferredCanvases.set(canvas, instanceId);
      this.mountedCanvases.add(instanceId);
      worker.postMessage(
        {
          type: 'mount',
          instanceId,
          canvas: offscreen,
          dpr: safeDpr,
          uiKind: inst.manifest.uiKind ?? 'generic',
          name: inst.manifest.name,
          params: paramObj,
          palette,
        },
        [offscreen],
      );
    }

    return () => {
      const timer = setTimeout(() => {
        this.pendingUnmounts.delete(instanceId);
        this.mountedCanvases.delete(instanceId);
        this.uiWorker?.postMessage({ type: 'unmount', instanceId });
      }, 0);
      this.pendingUnmounts.set(instanceId, timer);
    };
  }

  setParam(instanceId: string, paramId: string | number, value: number): void {
    const inst = this.instances.get(instanceId);
    if (!inst) return;
    const key = String(paramId);
    const spec = resolveParamSpec(inst.manifest.params, paramId);
    if (spec?.readonly) return;

    const canonicalKey = spec ? (spec.key ?? String(spec.id)) : key;
    inst.params.set(canonicalKey, value);
    const numId = spec ? spec.id : Number(paramId);
    if (Number.isFinite(numId)) {
      dspHost.setExternalParam(inst.trackId, inst.slotId, numId, value);
    }
    if (this.uiWorker && this.mountedCanvases.has(instanceId)) {
      this.uiWorker.postMessage({
        type: 'param',
        instanceId,
        paramId: canonicalKey,
        value,
      });
    }
  }

  getInstance(instanceId: string): PluginInstance | undefined {
    return this.instances.get(instanceId);
  }

  getManifest(pluginId?: string): PluginManifest | undefined {
    if (!pluginId) return undefined;
    for (const inst of this.instances.values()) {
      if (inst.manifest.id === pluginId) return inst.manifest;
    }
    return cachedShelf?.find((m) => m.id === pluginId);
  }

  private isHostManagedInstance(instanceId: string): boolean {
    return (
      this.hostManagedIds.has(instanceId) ||
      instanceId === '__inst_synth__' ||
      instanceId.startsWith('__inst_synth_') ||
      instanceId === '__spatial__' ||
      instanceId.startsWith('__spatial_') ||
      instanceId === '__master_eq__' ||
      instanceId === '__master_limiter__' ||
      instanceId.startsWith('__mod_route_')
    );
  }

  destroy(instanceId: string, opts?: { skipHostRemove?: boolean }): void {
    const inst = this.instances.get(instanceId);
    this.instanceGenerations.set(instanceId, (this.instanceGenerations.get(instanceId) ?? 0) + 1);
    const pendingTimer = this.pendingUnmounts.get(instanceId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingUnmounts.delete(instanceId);
    }
    if (this.mountedCanvases.has(instanceId)) {
      this.mountedCanvases.delete(instanceId);
      this.uiWorker?.postMessage({ type: 'unmount', instanceId });
    }
    this.instances.delete(instanceId);
    this.instanceModules.delete(instanceId);
    this.pendingInstantiations.delete(instanceId);
    this.telemetryListeners.delete(instanceId);
    this.hostManagedIds.delete(instanceId);
    if (inst && !opts?.skipHostRemove) {
      const bridge = dspHost as unknown as ExtendedDspHostBridge;
      bridge.detachExternalPlugin?.(inst.trackId, inst.slotId);
    }
  }

  destroyTrack(trackId: string, opts?: { skipHostRemove?: boolean }): void {
    this.pendingTrackMounts.delete(trackId);
    this.pendingTrackNotes.delete(trackId);
    for (const [id, inst] of [...this.instances.entries()]) {
      if (inst.trackId === trackId) {
        this.destroy(id, opts);
      }
    }
  }

  async hydrateTracks(
    tracks: readonly DAWTrack[],
    auxReturns?: AuxReturns,
    auxBuses?: Readonly<Record<number, string | { id?: string; devices?: readonly Device[] }>>,
  ): Promise<void> {
    const desired = new Map<
      string,
      {
        trackId: string;
        deviceId: string;
        pluginId: string;
        params: Record<string, number>;
        stateBase64?: string;
      }
    >();
    const collectDevices = (trackId: string, devices: readonly Device[] | undefined) => {
      for (const rawDev of devices ?? []) {
        const dev = migrateRetiredDevice(rawDev);
        if (dev.kind !== 'wclap' || !dev.pluginId) continue;
        const numericParams: Record<string, number> = {};
        for (const [k, v] of Object.entries(dev.params ?? {})) {
          if (typeof v === 'number' && Number.isFinite(v)) {
            numericParams[k] = v;
          }
        }
        const devState = (dev as Device & { stateBase64?: string }).stateBase64;
        desired.set(dev.id, {
          trackId,
          deviceId: dev.id,
          pluginId: dev.pluginId,
          params: numericParams,
          ...(typeof devState === 'string' && devState.length > 0 ? { stateBase64: devState } : {}),
        });
      }
    };
    const trackById = new Map<string, DAWTrack>();
    for (const track of tracks) {
      trackById.set(track.id, track);
      collectDevices(track.id, track.devices);
    }
    if (auxReturns) {
      collectDevices('__aux_a__', auxReturns.a?.devices);
      collectDevices('__aux_b__', auxReturns.b?.devices);
    }
    const preservedAuxTrackIds = new Set<string>();
    if (auxBuses) {
      for (let idx = 0; idx < 16; idx++) {
        const entry = auxBuses[idx];
        if (!entry) continue;
        if (typeof entry === 'string') {
          const auxTrack = trackById.get(entry);
          if (auxTrack) {
            collectDevices(auxTrack.id, auxTrack.devices);
          } else {
            preservedAuxTrackIds.add(entry);
          }
        } else if (typeof entry === 'object') {
          const busTrackId =
            typeof entry.id === 'string' && entry.id.length > 0
              ? entry.id
              : idx === 0
                ? '__aux_a__'
                : idx === 1
                  ? '__aux_b__'
                  : `__aux_${idx}__`;
          collectDevices(busTrackId, entry.devices);
        }
      }
    }

    for (const [id, inst] of [...this.instances.entries()]) {
      if (this.isHostManagedInstance(id)) continue;
      if (preservedAuxTrackIds.has(inst.trackId)) continue;
      const target = desired.get(id);
      if (!target || target.trackId !== inst.trackId || target.pluginId !== inst.manifest.id) {
        this.destroy(id);
      }
    }
    for (const id of [...this.pendingInstantiations.keys()]) {
      if (this.isHostManagedInstance(id)) continue;
      if (!desired.has(id)) {
        this.destroy(id);
      }
    }

    const syncMountedEntry = async (
      entry: {
        deviceId: string;
        params: Record<string, number>;
        stateBase64?: string;
      },
      existing: PluginInstance,
    ): Promise<void> => {
      if (entry.stateBase64 && entry.stateBase64 !== existing.stateBase64) {
        try {
          await this.loadStateBase64(entry.deviceId, entry.stateBase64);
        } catch (err) {
          console.warn(`[wclap] failed to apply persisted stateBase64 to ${entry.deviceId}:`, err);
        }
        return;
      }
      for (const [pk, pv] of Object.entries(entry.params)) {
        const spec = resolveParamSpec(existing.manifest.params, pk);
        const canonicalKey = spec ? (spec.key ?? String(spec.id)) : pk;
        if (existing.params.get(canonicalKey) !== pv) {
          this.setParam(entry.deviceId, canonicalKey, pv);
        }
      }
    };

    const existingTasks: Promise<void>[] = [];
    const needMount: Array<{
      trackId: string;
      deviceId: string;
      pluginId: string;
      params: Record<string, number>;
      stateBase64?: string;
    }> = [];

    for (const entry of desired.values()) {
      const existing = this.instances.get(entry.deviceId);
      if (existing) {
        existingTasks.push(syncMountedEntry(entry, existing));
        continue;
      }
      const inFlight = this.pendingInstantiations.get(entry.deviceId);
      if (inFlight) {
        existingTasks.push(
          inFlight
            .then(async (mounted) => {
              if (mounted && this.instances.get(entry.deviceId) === mounted) {
                await syncMountedEntry(entry, mounted);
              }
            })
            .catch((err) => {
              console.warn(`[wclap] deduplicated hydration wait failed for ${entry.deviceId}:`, err);
            }),
        );
        continue;
      }
      needMount.push(entry);
    }

    if (needMount.length === 0) {
      await Promise.all(existingTasks);
      return;
    }

    const shelf = await fetchPluginShelf();
    const byId = new Map(shelf.map((m) => [m.id, m]));

    const mountTasks = needMount.map(async (entry) => {
      const alreadyMounted = this.instances.get(entry.deviceId);
      if (alreadyMounted) {
        await syncMountedEntry(entry, alreadyMounted);
        return;
      }
      const existingFlight = this.pendingInstantiations.get(entry.deviceId);
      if (existingFlight) {
        const mounted = await existingFlight;
        if (mounted && this.instances.get(entry.deviceId) === mounted) {
          await syncMountedEntry(entry, mounted);
        }
        return;
      }
      const manifest = byId.get(entry.pluginId);
      if (!manifest) return;
      const gen = this.instanceGenerations.get(entry.deviceId) ?? 0;
      const flight: Promise<PluginInstance | null> = (async (): Promise<PluginInstance | null> => {
        try {
          const inst = await this.instantiate(
            manifest,
            entry.trackId,
            entry.deviceId,
            entry.params,
            entry.stateBase64,
          );
          if ((this.instanceGenerations.get(entry.deviceId) ?? 0) !== gen) {
            this.destroy(entry.deviceId);
            return null;
          }
          return inst;
        } catch (err) {
          console.warn(
            `[wclap] failed to hydrate plugin ${entry.pluginId} (${entry.deviceId}):`,
            err,
          );
          return null;
        }
      })();
      this.pendingInstantiations.set(entry.deviceId, flight);
      let trackMounts = this.pendingTrackMounts.get(entry.trackId);
      if (!trackMounts) {
        trackMounts = new Set();
        this.pendingTrackMounts.set(entry.trackId, trackMounts);
      }
      trackMounts.add(entry.deviceId);
      try {
        await flight;
      } finally {
        if (this.pendingInstantiations.get(entry.deviceId) === flight) {
          this.pendingInstantiations.delete(entry.deviceId);
        }
        const curMounts = this.pendingTrackMounts.get(entry.trackId);
        if (curMounts) {
          curMounts.delete(entry.deviceId);
          if (curMounts.size === 0) this.pendingTrackMounts.delete(entry.trackId);
        }
      }
    });

    await Promise.all([...existingTasks, ...mountTasks]);
  }

  /**
   * Instantiates a built-in shelf plugin (`space.rawchunks.space`, `space.rawchunks.synth`, etc.)
   * into a track slot through the canonical BLAKE3-verified + OPFS-HRIR pipeline.
   */
  async instantiateBuiltin(
    pluginId: string,
    trackId: string,
    slotId: string,
    opts?: {
      initialParams?: Record<string, number>;
      stateBase64?: string;
      index?: number;
      targetHost?: ExtendedDspHostBridge & { isReady?: boolean; init?: () => Promise<void> };
    },
  ): Promise<PluginInstance | null> {
    const customHost = Boolean(opts?.targetHost && opts.targetHost !== (dspHost as unknown));
    if (!customHost) {
      this.hostManagedIds.add(slotId);
    }
    const existing = customHost ? undefined : this.instances.get(slotId);
    if (existing && existing.trackId === trackId && existing.manifest.id === pluginId) {
      if (opts?.initialParams) {
        for (const [k, v] of Object.entries(opts.initialParams)) {
          if (Number.isFinite(v)) this.setParam(slotId, k, v);
        }
      }
      return existing;
    }
    const inflight = customHost ? undefined : this.pendingInstantiations.get(slotId);
    if (inflight) {
      return inflight;
    }
    const shelf = await fetchPluginShelf();
    const manifest = shelf.find((m) => m.id === pluginId);
    if (!manifest) return null;
    const gen = this.instanceGenerations.get(slotId) ?? 0;
    const task: Promise<PluginInstance | null> = (async () => {
      try {
        const inst = await this.instantiate(
          manifest,
          trackId,
          slotId,
          opts?.initialParams,
          opts?.stateBase64,
          {
            ...(opts?.index !== undefined ? { index: opts.index } : {}),
            ...(opts?.targetHost ? { targetHost: opts.targetHost } : {}),
          },
        );
        if (!customHost && (this.instanceGenerations.get(slotId) ?? 0) !== gen) {
          this.destroy(slotId);
          return null;
        }
        return inst;
      } catch (err) {
        console.warn(`[wclap] builtin mount failed for ${pluginId} (${trackId}:${slotId}):`, err);
        return null;
      }
    })();
    if (!customHost) {
      this.pendingInstantiations.set(slotId, task);
      let trackMounts = this.pendingTrackMounts.get(trackId);
      if (!trackMounts) {
        trackMounts = new Set();
        this.pendingTrackMounts.set(trackId, trackMounts);
      }
      trackMounts.add(slotId);
    }
    try {
      return await task;
    } finally {
      if (!customHost && this.pendingInstantiations.get(slotId) === task) {
        this.pendingInstantiations.delete(slotId);
      }
      if (!customHost) {
        const curMounts = this.pendingTrackMounts.get(trackId);
        if (curMounts) {
          curMounts.delete(slotId);
          if (curMounts.size === 0) this.pendingTrackMounts.delete(trackId);
        }
      }
    }
  }

  destroyAll(opts?: { skipHostRemove?: boolean }): void {
    this.pendingTrackMounts.clear();
    this.pendingTrackNotes.clear();
    const allIds = new Set<string>([
      ...this.instances.keys(),
      ...this.pendingInstantiations.keys(),
    ]);
    for (const id of allIds) {
      this.destroy(id, opts);
    }
  }
}

export const wclapHost = new WclapHost();

const hostBridgeInit = dspHost as unknown as ExtendedDspHostBridge;
hostBridgeInit.registerBuiltinPluginLoader?.(async (pluginId, trackId, slotId, opts) => {
  await wclapHost.instantiateBuiltin(pluginId, trackId, slotId, opts);
});
