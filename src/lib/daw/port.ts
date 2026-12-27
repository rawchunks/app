/**
 * Progressive AudioWorklet Transport (`port.ts`)
 * - Uses lock-free `SharedArrayBuffer` + `Atomics` SPSC ring buffers when isolated
 *   (`Document-Isolation-Policy: isolate-and-require-corp` / `crossOriginIsolated === true`).
 * - Cleanly operates over pooled transferable `MessagePort` when not isolated (Safari / Firefox).
 * - Zero `Atomics.wait` calls anywhere (strictly wait-free on both main and audio threads).
 */

export type TransportMode = 'sab' | 'messageport';

export const SAB_RING_HEADER_WORDS = 4; // [writeIdx, readIdx, capacity, dropped]
export const SAB_CMD_STRIDE_WORDS = 10; // 40 bytes per command slot
export const SAB_CMD_CAPACITY = 256;    // power-of-2 slots
export const SAB_CAPTURE_SAMPLES = 32768; // interleaved stereo f32 ring (~341ms @ 48kHz)
export const SAB_TELEMETRY_HEADER_WORDS = 4; // [seq, ackTransportSeq, cpuLoadMilli, floatLen]
export const SAB_ERB_HEADER_WORDS = 4; // [seq, count, stride=33, bands=32]
export const SAB_ERB_BANDS = 32;
export const SAB_ERB_TRACK_STRIDE = 33;
export const SAB_ERB_MAX_TRACKS = 32;
export const SAB_ERB_FLOATS = SAB_ERB_MAX_TRACKS * SAB_ERB_TRACK_STRIDE; // 1056 floats

export const CMD_OP_NOTE = 1;
export const CMD_OP_PARAM = 2;

export interface RealtimeNoteCommand {
  trackId: number;
  pitch: number;
  velocity: number;
  isOn: number; // 0=off, 1=on, 2=mpe expression
  sampleOffset: number;
  channel: number;
  pitchBend: number;
  slide: number;
  pressure: number;
}

export interface SharedTelemetrySnapshot {
  view: Float32Array;
  ackTransportSeq: number;
  cpuLoad: number;
  seq: number;
}

export interface SharedErbSnapshot {
  count: number;
  stride: number;
  bands: number;
  data: Float32Array;
  seq: number;
}

export interface WorkletTransportHandshake {
  mode: TransportMode;
  telemetrySab?: SharedArrayBuffer;
  cmdSab?: SharedArrayBuffer;
  captureSab?: SharedArrayBuffer;
  erbSab?: SharedArrayBuffer;
}

export function isSharedBufferIsolated(): boolean {
  if (typeof SharedArrayBuffer === 'undefined' || typeof Atomics === 'undefined') {
    return false;
  }
  const isolated = Boolean(
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated,
  );
  if (!isolated) return false;
  try {
    const probe = new SharedArrayBuffer(16);
    return probe.byteLength === 16;
  } catch {
    return false;
  }
}

/**
 * Wait-free Single-Producer Single-Consumer ring buffer for `Float32Array` audio streams.
 */
export class SharedFloatRing {
  public readonly buffer: SharedArrayBuffer;
  public readonly capacity: number;
  private readonly ctrl: Uint32Array;
  private readonly data: Float32Array;

  constructor(capacityOrBuffer: number | SharedArrayBuffer) {
    if (typeof capacityOrBuffer === 'number') {
      const cap = Math.max(64, 1 << Math.ceil(Math.log2(capacityOrBuffer)));
      this.capacity = cap;
      this.buffer = new SharedArrayBuffer((SAB_RING_HEADER_WORDS + cap) * 4);
      this.ctrl = new Uint32Array(this.buffer, 0, SAB_RING_HEADER_WORDS);
      this.data = new Float32Array(this.buffer, SAB_RING_HEADER_WORDS * 4, cap);
      Atomics.store(this.ctrl, 0, 0);
      Atomics.store(this.ctrl, 1, 0);
      Atomics.store(this.ctrl, 2, cap);
      Atomics.store(this.ctrl, 3, 0);
    } else {
      this.buffer = capacityOrBuffer;
      this.ctrl = new Uint32Array(this.buffer, 0, SAB_RING_HEADER_WORDS);
      const cap = Atomics.load(this.ctrl, 2) || Math.floor((this.buffer.byteLength - SAB_RING_HEADER_WORDS * 4) / 4);
      this.capacity = cap;
      this.data = new Float32Array(this.buffer, SAB_RING_HEADER_WORDS * 4, cap);
    }
  }

  public availableRead(): number {
    const w = Atomics.load(this.ctrl, 0);
    const r = Atomics.load(this.ctrl, 1);
    return Math.min(this.capacity, (w - r) >>> 0);
  }

  public availableWrite(): number {
    return Math.max(0, this.capacity - this.availableRead());
  }

  public write(samples: Float32Array): number {
    const n = samples.length;
    if (n === 0) return 0;
    const avail = this.availableWrite();
    const toWrite = Math.min(n, avail);
    if (toWrite < n) {
      Atomics.add(this.ctrl, 3, n - toWrite);
    }
    if (toWrite === 0) return 0;

    const w = Atomics.load(this.ctrl, 0);
    const mask = this.capacity - 1;
    const start = w & mask;
    const first = Math.min(toWrite, this.capacity - start);
    this.data.set(samples.subarray(0, first), start);
    if (toWrite > first) {
      this.data.set(samples.subarray(first, toWrite), 0);
    }
    Atomics.store(this.ctrl, 0, (w + toWrite) >>> 0);
    return toWrite;
  }

  public read(dst: Float32Array, maxCount = dst.length): number {
    const avail = this.availableRead();
    const toRead = Math.min(avail, maxCount, dst.length);
    if (toRead === 0) return 0;

    const r = Atomics.load(this.ctrl, 1);
    const mask = this.capacity - 1;
    const start = r & mask;
    const first = Math.min(toRead, this.capacity - start);
    dst.set(this.data.subarray(start, start + first), 0);
    if (toRead > first) {
      dst.set(this.data.subarray(0, toRead - first), first);
    }
    Atomics.store(this.ctrl, 1, (r + toRead) >>> 0);
    return toRead;
  }

  public droppedCount(): number {
    return Atomics.load(this.ctrl, 3) >>> 0;
  }
}

/**
 * Wait-free Single-Producer Single-Consumer fixed-stride ring buffer for real-time note/param commands.
 */
export class SharedCommandRing {
  public readonly buffer: SharedArrayBuffer;
  public readonly capacity: number;
  private readonly ctrl: Uint32Array;
  private readonly i32: Int32Array;
  private readonly f32: Float32Array;

  constructor(capacityOrBuffer: number | SharedArrayBuffer = SAB_CMD_CAPACITY) {
    if (typeof capacityOrBuffer === 'number') {
      const cap = Math.max(16, 1 << Math.ceil(Math.log2(capacityOrBuffer)));
      this.capacity = cap;
      this.buffer = new SharedArrayBuffer((SAB_RING_HEADER_WORDS + cap * SAB_CMD_STRIDE_WORDS) * 4);
      this.ctrl = new Uint32Array(this.buffer, 0, SAB_RING_HEADER_WORDS);
      this.i32 = new Int32Array(this.buffer, SAB_RING_HEADER_WORDS * 4, cap * SAB_CMD_STRIDE_WORDS);
      this.f32 = new Float32Array(this.buffer, SAB_RING_HEADER_WORDS * 4, cap * SAB_CMD_STRIDE_WORDS);
      Atomics.store(this.ctrl, 0, 0);
      Atomics.store(this.ctrl, 1, 0);
      Atomics.store(this.ctrl, 2, cap);
      Atomics.store(this.ctrl, 3, 0);
    } else {
      this.buffer = capacityOrBuffer;
      this.ctrl = new Uint32Array(this.buffer, 0, SAB_RING_HEADER_WORDS);
      const cap = Atomics.load(this.ctrl, 2) || SAB_CMD_CAPACITY;
      this.capacity = cap;
      this.i32 = new Int32Array(this.buffer, SAB_RING_HEADER_WORDS * 4, cap * SAB_CMD_STRIDE_WORDS);
      this.f32 = new Float32Array(this.buffer, SAB_RING_HEADER_WORDS * 4, cap * SAB_CMD_STRIDE_WORDS);
    }
  }

  public pushNote(cmd: RealtimeNoteCommand): boolean {
    const w = Atomics.load(this.ctrl, 0);
    const r = Atomics.load(this.ctrl, 1);
    if (((w - r) >>> 0) >= this.capacity) {
      Atomics.add(this.ctrl, 3, 1);
      return false;
    }
    const base = (w & (this.capacity - 1)) * SAB_CMD_STRIDE_WORDS;
    this.i32[base + 0] = CMD_OP_NOTE;
    this.i32[base + 1] = cmd.trackId | 0;
    this.i32[base + 2] = cmd.pitch | 0;
    this.i32[base + 3] = cmd.isOn | 0;
    this.i32[base + 4] = cmd.sampleOffset | 0;
    this.i32[base + 5] = cmd.channel | 0;
    this.f32[base + 6] = cmd.velocity;
    this.f32[base + 7] = cmd.pitchBend;
    this.f32[base + 8] = cmd.slide;
    this.f32[base + 9] = cmd.pressure;
    Atomics.store(this.ctrl, 0, (w + 1) >>> 0);
    return true;
  }

  public popNote(): RealtimeNoteCommand | null {
    const r = Atomics.load(this.ctrl, 1);
    const w = Atomics.load(this.ctrl, 0);
    if (((w - r) >>> 0) === 0) return null;
    const base = (r & (this.capacity - 1)) * SAB_CMD_STRIDE_WORDS;
    const op = this.i32[base + 0];
    if (op !== CMD_OP_NOTE) {
      Atomics.store(this.ctrl, 1, (r + 1) >>> 0);
      return null;
    }
    const cmd: RealtimeNoteCommand = {
      trackId: this.i32[base + 1] >>> 0,
      pitch: this.i32[base + 2] >>> 0,
      isOn: this.i32[base + 3] >>> 0,
      sampleOffset: this.i32[base + 4] >>> 0,
      channel: this.i32[base + 5] >>> 0,
      velocity: this.f32[base + 6],
      pitchBend: this.f32[base + 7],
      slide: this.f32[base + 8],
      pressure: this.f32[base + 9],
    };
    Atomics.store(this.ctrl, 1, (r + 1) >>> 0);
    return cmd;
  }

  public pendingCount(): number {
    return Math.min(this.capacity, (Atomics.load(this.ctrl, 0) - Atomics.load(this.ctrl, 1)) >>> 0);
  }
}

/**
 * Progressive host-side AudioWorklet transport:
 * - Upgrades automatically to SharedArrayBuffer SPSC rings + seqlock telemetry when DIP/COI isolated.
 * - Falls back cleanly to pooled transferable MessagePort everywhere else.
 */
export class WorkletTransport {
  public readonly mode: TransportMode;
  private port: MessagePort | null = null;
  private telemetrySab: SharedArrayBuffer | null = null;
  private telemetryCtrl: Int32Array | null = null;
  private telemetryData: Float32Array | null = null;
  private telemetryScratch: Float32Array;
  private lastTelemetrySeq = 0;
  private erbSab: SharedArrayBuffer | null = null;
  private erbCtrl: Int32Array | null = null;
  private erbData: Float32Array | null = null;
  private erbScratch = new Float32Array(SAB_ERB_FLOATS);
  private lastErbSeq = 0;
  private cmdRing: SharedCommandRing | null = null;
  private captureRing: SharedFloatRing | null = null;
  private captureScratch = new Float32Array(2048);

  constructor(options?: { telemetryFloats?: number; forceMode?: TransportMode }) {
    const telemetryLen = Math.max(730, options?.telemetryFloats ?? 730);
    this.telemetryScratch = new Float32Array(telemetryLen);

    const wantSab =
      options?.forceMode === 'sab'
        ? typeof SharedArrayBuffer !== 'undefined' && typeof Atomics !== 'undefined'
        : options?.forceMode === 'messageport'
          ? false
          : isSharedBufferIsolated();

    if (wantSab) {
      try {
        this.telemetrySab = new SharedArrayBuffer((SAB_TELEMETRY_HEADER_WORDS + telemetryLen) * 4);
        this.telemetryCtrl = new Int32Array(this.telemetrySab, 0, SAB_TELEMETRY_HEADER_WORDS);
        this.telemetryData = new Float32Array(
          this.telemetrySab,
          SAB_TELEMETRY_HEADER_WORDS * 4,
          telemetryLen,
        );
        Atomics.store(this.telemetryCtrl, 0, 0);
        Atomics.store(this.telemetryCtrl, 1, 0);
        Atomics.store(this.telemetryCtrl, 2, 0);
        Atomics.store(this.telemetryCtrl, 3, telemetryLen);
        this.cmdRing = new SharedCommandRing(SAB_CMD_CAPACITY);
        this.captureRing = new SharedFloatRing(SAB_CAPTURE_SAMPLES);
        this.erbSab = new SharedArrayBuffer((SAB_ERB_HEADER_WORDS + SAB_ERB_FLOATS) * 4);
        this.erbCtrl = new Int32Array(this.erbSab, 0, SAB_ERB_HEADER_WORDS);
        this.erbData = new Float32Array(this.erbSab, SAB_ERB_HEADER_WORDS * 4, SAB_ERB_FLOATS);
        Atomics.store(this.erbCtrl, 0, 0);
        Atomics.store(this.erbCtrl, 1, 0);
        Atomics.store(this.erbCtrl, 2, SAB_ERB_TRACK_STRIDE);
        Atomics.store(this.erbCtrl, 3, SAB_ERB_BANDS);
        this.mode = 'sab';
        return;
      } catch {
        this.telemetrySab = null;
        this.telemetryCtrl = null;
        this.telemetryData = null;
        this.erbSab = null;
        this.erbCtrl = null;
        this.erbData = null;
        this.cmdRing = null;
        this.captureRing = null;
      }
    }
    this.mode = 'messageport';
  }

  public attachPort(port: MessagePort, onMessage: (msg: any) => void): void {
    this.port = port;
    port.onmessage = (ev: MessageEvent) => onMessage(ev.data);
  }

  public getHandshakePayload(): WorkletTransportHandshake {
    if (this.mode === 'sab' && this.telemetrySab && this.cmdRing && this.captureRing) {
      return {
        mode: 'sab',
        telemetrySab: this.telemetrySab,
        cmdSab: this.cmdRing.buffer,
        captureSab: this.captureRing.buffer,
        ...(this.erbSab ? { erbSab: this.erbSab } : {}),
      };
    }
    return { mode: 'messageport' };
  }

  public post(msg: Record<string, unknown>, transfer?: Transferable[]): boolean {
    if (!this.port) return false;
    try {
      if (transfer && transfer.length > 0) {
        this.port.postMessage(msg, transfer);
      } else {
        this.port.postMessage(msg);
      }
      return true;
    } catch {
      return false;
    }
  }

  public pushRealtimeNote(cmd: RealtimeNoteCommand): boolean {
    if (this.mode === 'sab' && this.cmdRing) {
      if (this.cmdRing.pushNote(cmd)) return true;
    }
    return this.post({
      type: 'event.note',
      trackId: cmd.trackId,
      pitch: cmd.pitch,
      velocity: cmd.velocity,
      isOn: cmd.isOn,
      sampleOffset: cmd.sampleOffset,
      channel: cmd.channel,
      pitchBend: cmd.pitchBend,
      slide: cmd.slide,
      pressure: cmd.pressure,
    });
  }

  /**
   * Wait-free seqlock read of the latest SharedArrayBuffer telemetry frame (returns null if unchanged).
   */
  public pollSharedTelemetry(): SharedTelemetrySnapshot | null {
    if (this.mode !== 'sab' || !this.telemetryCtrl || !this.telemetryData) return null;
    const seq1 = Atomics.load(this.telemetryCtrl, 0);
    if (seq1 === this.lastTelemetrySeq || (seq1 & 1) === 1 || seq1 === 0) {
      return null;
    }
    const len = Math.min(this.telemetryScratch.length, Atomics.load(this.telemetryCtrl, 3) || this.telemetryData.length);
    const ackTransportSeq = Atomics.load(this.telemetryCtrl, 1);
    const cpuLoadMilli = Atomics.load(this.telemetryCtrl, 2);
    this.telemetryScratch.set(this.telemetryData.subarray(0, len), 0);
    const seq2 = Atomics.load(this.telemetryCtrl, 0);
    if (seq1 !== seq2) return null;
    this.lastTelemetrySeq = seq2;
    return {
      view: this.telemetryScratch.subarray(0, len),
      ackTransportSeq,
      cpuLoad: cpuLoadMilli / 10000,
      seq: seq2,
    };
  }

  /**
   * Wait-free seqlock read of the latest 32-band per-track ERB masking energy frame.
   */
  public pollSharedErb(): SharedErbSnapshot | null {
    if (this.mode !== 'sab' || !this.erbCtrl || !this.erbData) return null;
    const seq1 = Atomics.load(this.erbCtrl, 0);
    if (seq1 === this.lastErbSeq || (seq1 & 1) === 1 || seq1 === 0) {
      return null;
    }
    const count = Math.max(0, Math.min(SAB_ERB_MAX_TRACKS, Atomics.load(this.erbCtrl, 1)));
    const stride = Atomics.load(this.erbCtrl, 2) || SAB_ERB_TRACK_STRIDE;
    const bands = Atomics.load(this.erbCtrl, 3) || SAB_ERB_BANDS;
    const total = Math.min(this.erbScratch.length, count * stride);
    if (total > 0) {
      this.erbScratch.set(this.erbData.subarray(0, total), 0);
    }
    const seq2 = Atomics.load(this.erbCtrl, 0);
    if (seq1 !== seq2) return null;
    this.lastErbSeq = seq2;
    return {
      count,
      stride,
      bands,
      data: this.erbScratch.subarray(0, total),
      seq: seq2,
    };
  }

  /**
   * Drains interleaved stereo `[L0, R0, ...]` capture samples from the SAB ring when active.
   */
  public drainSharedCapture(onChunk: (left: Float32Array, right: Float32Array) => void): number {
    if (this.mode !== 'sab' || !this.captureRing) return 0;
    let totalFrames = 0;
    while (this.captureRing.availableRead() >= 2) {
      const want = Math.min(this.captureScratch.length, this.captureRing.availableRead() & ~1);
      if (want < 2) break;
      const got = this.captureRing.read(this.captureScratch, want);
      const frames = got >> 1;
      if (frames <= 0) break;
      const left = new Float32Array(frames);
      const right = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        left[i] = this.captureScratch[i * 2];
        right[i] = this.captureScratch[i * 2 + 1];
      }
      onChunk(left, right);
      totalFrames += frames;
    }
    return totalFrames;
  }

  public recycleTelemetryBuffer(buffer: ArrayBuffer): void {
    if (!this.port) return;
    try {
      this.port.postMessage({ type: 'telemetry.recycle', buffer }, [buffer]);
    } catch (err) {
      console.warn('[port] telemetry buffer recycle failed:', err);
    }
  }

  public recycleCaptureBuffers(left: ArrayBuffer, right: ArrayBuffer): boolean {
    if (!this.port) return false;
    if (
      !(left instanceof ArrayBuffer) ||
      !(right instanceof ArrayBuffer) ||
      left.byteLength === 0 ||
      right.byteLength === 0 ||
      left === right
    ) {
      return false;
    }
    try {
      this.port.postMessage({ type: 'capture.recycle', left, right }, [left, right]);
      return true;
    } catch (err) {
      console.warn('[port] capture buffer recycle failed:', err);
      return false;
    }
  }

  public hasPendingCapture(): boolean {
    return Boolean(this.mode === 'sab' && this.captureRing && this.captureRing.availableRead() >= 2);
  }

  public getCommandRing(): SharedCommandRing | null {
    return this.cmdRing;
  }

  public getCaptureRing(): SharedFloatRing | null {
    return this.captureRing;
  }

  public dispose(): void {
    if (this.port) {
      this.port.onmessage = null;
      this.port = null;
    }
  }
}
