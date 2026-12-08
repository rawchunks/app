/**
 * 60-Second Retrospective Audio Logger (`logger.ts`)
 * - Lock-free circular stereo `Float32Array` ring buffer (`maxSec = 60`, ~23 MB @ 48 kHz)
 * - Fed live from microphone / AudioWorklet dry input when enabled
 * - Instant chronological capture into an `AudioBuffer` ready for timeline insertion
 */

export const AUDIO_LOGGER_MAX_SEC = 60;

export interface AudioLoggerState {
  active: boolean;
  sampleRate: number;
  maxSec: number;
  bufferedSec: number;
  bufferedFrames: number;
  peakLevel: number;
}

export interface CapturedStereo {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  durationSec: number;
}

/**
 * Creates a real `AudioBuffer` in browser contexts, or a complete spec-compatible
 * `AudioBuffer` instance in headless Node/jsdom environments.
 */
export function createStereoAudioBuffer(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
): AudioBuffer {
  const sr = Math.max(8000, Math.round(sampleRate || 48000));
  const frames = Math.max(1, Math.min(left.length, right.length));
  const lCopy = left.length === frames ? new Float32Array(left) : left.slice(0, frames);
  const rCopy = right.length === frames ? new Float32Array(right) : right.slice(0, frames);

  if (typeof AudioBuffer !== 'undefined') {
    try {
      const buf = new AudioBuffer({ length: frames, numberOfChannels: 2, sampleRate: sr });
      buf.getChannelData(0).set(lCopy);
      buf.getChannelData(1).set(rCopy);
      return buf;
    } catch {
      // Fall through to OfflineAudioContext or headless shape
    }
  }

  if (typeof OfflineAudioContext !== 'undefined') {
    try {
      const ctx = new OfflineAudioContext(2, frames, sr);
      const buf = ctx.createBuffer(2, frames, sr);
      buf.getChannelData(0).set(lCopy);
      buf.getChannelData(1).set(rCopy);
      return buf;
    } catch {
      // Fall through to headless shape
    }
  }

  const channels = [lCopy, rCopy];
  return {
    sampleRate: sr,
    length: frames,
    duration: frames / sr,
    numberOfChannels: 2,
    getChannelData: (ch: number) => channels[ch === 0 ? 0 : 1],
    copyFromChannel: (dest: Float32Array, ch: number, bufferOffset = 0) => {
      const src = channels[ch === 0 ? 0 : 1];
      const count = Math.min(dest.length, Math.max(0, src.length - bufferOffset));
      if (count > 0) dest.set(src.subarray(bufferOffset, bufferOffset + count), 0);
    },
    copyToChannel: (src: Float32Array, ch: number, bufferOffset = 0) => {
      const dst = channels[ch === 0 ? 0 : 1];
      const count = Math.min(src.length, Math.max(0, dst.length - bufferOffset));
      if (count > 0) dst.set(src.subarray(0, count), bufferOffset);
    },
  } as unknown as AudioBuffer;
}

type LoggerLifecycleHook = (active: boolean, sampleRate: number) => Promise<void> | void;

export class AudioLogger {
  private readonly maxSec: number;
  private sampleRate = 48000;
  private capacityFrames = 0;
  private leftRing: Float32Array | null = null;
  private rightRing: Float32Array | null = null;
  private writePos = 0;
  private totalWritten = 0;
  private active = false;
  private peakLevel = 0;
  private lifecycleHook: LoggerLifecycleHook | null = null;
  private listeners = new Set<(bufferedSec: number) => void>();
  private lastNotifiedSec = 0;

  public subscribe(listener: (bufferedSec: number) => void): () => void {
    this.listeners.add(listener);
    const curSec = Math.floor(this.getState().bufferedSec);
    listener(curSec);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyBufferedSec(): void {
    if (this.listeners.size === 0) return;
    const sec = Math.floor(this.getState().bufferedSec);
    if (sec === this.lastNotifiedSec) return;
    this.lastNotifiedSec = sec;
    for (const listener of this.listeners) {
      try {
        listener(sec);
      } catch (err) {
        console.warn('[logger] subscriber error:', err);
      }
    }
  }

  constructor(maxSec = AUDIO_LOGGER_MAX_SEC) {
    this.maxSec = Math.max(1, Math.min(300, maxSec));
  }

  /**
   * Registers the audio host hook (wired by `DspHost`) that enables/disables live input capture.
   */
  public bindHostLifecycle(hook: LoggerLifecycleHook | null): void {
    this.lifecycleHook = hook;
  }

  private ensureAllocated(sr: number): void {
    const safeSr = Math.max(8000, Math.min(192000, Math.round(sr || this.sampleRate || 48000)));
    const wantedFrames = Math.round(safeSr * this.maxSec);
    if (this.leftRing && this.rightRing && this.capacityFrames === wantedFrames && this.sampleRate === safeSr) {
      return;
    }
    this.sampleRate = safeSr;
    this.capacityFrames = wantedFrames;
    this.leftRing = new Float32Array(wantedFrames);
    this.rightRing = new Float32Array(wantedFrames);
    this.writePos = 0;
    this.totalWritten = 0;
    this.peakLevel = 0;
  }

  public async start(sampleRate?: number): Promise<boolean> {
    this.ensureAllocated(sampleRate ?? this.sampleRate);
    this.active = true;
    try {
      await this.lifecycleHook?.(true, this.sampleRate);
    } catch {
      // Host live mic permission may be unavailable in headless tests; keep ring ready for manual pushes
    }
    return true;
  }

  public stop(): void {
    this.active = false;
    try {
      void this.lifecycleHook?.(false, this.sampleRate);
    } catch {
      // Ignore teardown errors
    }
  }

  /**
   * Pushes either planar stereo `(left, right)`, interleaved stereo `([L0, R0, ...])`,
   * or mono `(samples, undefined, false)` frames into the 60s circular ring buffer.
   */
  public pushInterleavedOrStereo(
    leftOrInterleaved: Float32Array,
    right?: Float32Array,
    interleaved = true,
  ): void {
    if (!leftOrInterleaved || leftOrInterleaved.length === 0) return;
    this.ensureAllocated(this.sampleRate);
    const lRing = this.leftRing!;
    const rRing = this.rightRing!;
    const cap = this.capacityFrames;
    let peak = 0;

    if (right) {
      const frames = Math.min(leftOrInterleaved.length, right.length);
      if (frames === 0) return;
      for (let i = 0; i < frames; i++) {
        const sl = leftOrInterleaved[i];
        const sr = right[i];
        lRing[this.writePos] = sl;
        rRing[this.writePos] = sr;
        const a = Math.abs(sl);
        const b = Math.abs(sr);
        if (a > peak) peak = a;
        if (b > peak) peak = b;
        this.writePos += 1;
        if (this.writePos >= cap) this.writePos = 0;
      }
      this.totalWritten += frames;
    } else if (interleaved) {
      const frames = leftOrInterleaved.length >> 1;
      if (frames === 0) return;
      for (let i = 0; i < frames; i++) {
        const sl = leftOrInterleaved[i * 2];
        const sr = leftOrInterleaved[i * 2 + 1];
        lRing[this.writePos] = sl;
        rRing[this.writePos] = sr;
        const a = Math.abs(sl);
        const b = Math.abs(sr);
        if (a > peak) peak = a;
        if (b > peak) peak = b;
        this.writePos += 1;
        if (this.writePos >= cap) this.writePos = 0;
      }
      this.totalWritten += frames;
    } else {
      const frames = leftOrInterleaved.length;
      for (let i = 0; i < frames; i++) {
        const s = leftOrInterleaved[i];
        lRing[this.writePos] = s;
        rRing[this.writePos] = s;
        const a = Math.abs(s);
        if (a > peak) peak = a;
        this.writePos += 1;
        if (this.writePos >= cap) this.writePos = 0;
      }
      this.totalWritten += frames;
    }

    this.peakLevel = peak > this.peakLevel ? peak : this.peakLevel * 0.85 + peak * 0.15;
    this.notifyBufferedSec();
  }

  public getState(): AudioLoggerState {
    const bufferedFrames = Math.min(this.totalWritten, this.capacityFrames);
    return {
      active: this.active,
      sampleRate: this.sampleRate,
      maxSec: this.maxSec,
      bufferedSec: this.sampleRate > 0 ? bufferedFrames / this.sampleRate : 0,
      bufferedFrames,
      peakLevel: this.peakLevel,
    };
  }

  /**
   * Extracts up to `seconds` (default: entire ring up to 60s) in exact chronological order.
   */
  public captureStereo(seconds?: number): CapturedStereo | null {
    if (!this.leftRing || !this.rightRing || this.totalWritten === 0) return null;
    const cap = this.capacityFrames;
    const available = Math.min(this.totalWritten, cap);
    const requested =
      seconds !== undefined && Number.isFinite(seconds) && seconds > 0
        ? Math.min(available, Math.max(1, Math.round(seconds * this.sampleRate)))
        : available;
    if (requested <= 0) return null;

    const outL = new Float32Array(requested);
    const outR = new Float32Array(requested);
    const startPos = (this.writePos - requested + cap) % cap;
    const firstPart = Math.min(requested, cap - startPos);

    outL.set(this.leftRing.subarray(startPos, startPos + firstPart), 0);
    outR.set(this.rightRing.subarray(startPos, startPos + firstPart), 0);
    if (requested > firstPart) {
      const rem = requested - firstPart;
      outL.set(this.leftRing.subarray(0, rem), firstPart);
      outR.set(this.rightRing.subarray(0, rem), firstPart);
    }

    return {
      left: outL,
      right: outR,
      sampleRate: this.sampleRate,
      durationSec: requested / this.sampleRate,
    };
  }

  /**
   * Captures the last `seconds` (default: full buffered history up to 60s) into an `AudioBuffer`.
   */
  public captureLast(seconds?: number): AudioBuffer | null {
    const stereo = this.captureStereo(seconds);
    if (!stereo) return null;
    return createStereoAudioBuffer(stereo.left, stereo.right, stereo.sampleRate);
  }

  public clear(): void {
    this.writePos = 0;
    this.totalWritten = 0;
    this.peakLevel = 0;
    this.leftRing?.fill(0);
    this.rightRing?.fill(0);
    this.notifyBufferedSec();
  }
}

export const audioLogger = new AudioLogger(AUDIO_LOGGER_MAX_SEC);
