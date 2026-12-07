/**
 * Polyphonic Decoupled Clip Time-Stretching (`stretch.ts`)
 * Powered by Signalsmith Stretch (MIT WASM AudioWorklet inside OfflineAudioContext).
 * Changes clip duration (`0.25x – 4.0x`) cleanly WITHOUT shifting pitch or smearing chords.
 */

export interface StretchOptions {
  /** Time stretch multiplier (>1.0 = slower/longer, <1.0 = faster/shorter). */
  timeRatio: number;
  /** Optional independent pitch shift in semitones (default 0). */
  semitones?: number;
  /** Optional independent formant shift in semitones (default 0). */
  formantSemitones?: number;
  /** Preserve natural formants when shifting pitch (default true). */
  formantCompensation?: boolean;
  /** High-frequency tonality limit Hz (default 8000). */
  tonalityHz?: number;
}

interface SignalsmithStretchNode extends AudioNode {
  addBuffers(buffers: Float32Array[]): Promise<number>;
  dropBuffers(toSeconds?: number): Promise<unknown>;
  schedule(opts: {
    output?: number;
    active?: boolean;
    input?: number;
    rate?: number;
    semitones?: number;
    tonalityHz?: number;
    formantSemitones?: number;
    formantCompensation?: boolean;
  }): Promise<void>;
  configure(opts: { preset?: 'default' | 'cheaper'; blockMs?: number; intervalMs?: number }): Promise<void>;
}

/**
 * Time-stretches an `AudioBuffer` off the main thread using Signalsmith Stretch MIT WASM.
 * Output length scales strictly by `timeRatio` while pitch stays invariant (unless `semitones` is set).
 */
export async function stretchAudioBuffer(
  source: AudioBuffer,
  opts: StretchOptions,
): Promise<AudioBuffer> {
  const timeRatio = Math.max(0.25, Math.min(4.0, Number(opts.timeRatio) || 1.0));
  const semitones = Number(opts.semitones) || 0;
  const formantSemitones = Number(opts.formantSemitones) || 0;

  if (Math.abs(timeRatio - 1.0) < 1e-3 && Math.abs(semitones) < 1e-3 && Math.abs(formantSemitones) < 1e-2) {
    return source;
  }

  if (typeof OfflineAudioContext === 'undefined') {
    throw new Error('OfflineAudioContext is required for polyphonic time-stretching');
  }

  const sr = source.sampleRate || 48000;
  const channels = Math.max(1, Math.min(2, source.numberOfChannels));
  const outFrames = Math.max(128, Math.round(source.length * timeRatio));
  const offline = new OfflineAudioContext(channels, outFrames, sr);

  const mod = await import('signalsmith-stretch');
  const createStretch = (mod.default ?? mod) as unknown as (
    ctx: BaseAudioContext,
    channelOptions?: AudioWorkletNodeOptions,
  ) => Promise<SignalsmithStretchNode>;

  const stretch = await createStretch(offline, {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [channels],
  });

  const channelData: Float32Array[] = [];
  for (let c = 0; c < channels; c++) {
    channelData.push(new Float32Array(source.getChannelData(c)));
  }

  await stretch.configure({ preset: 'default' });
  await stretch.addBuffers(channelData);
  await stretch.schedule({
    output: 0,
    active: true,
    input: 0,
    rate: 1 / timeRatio,
    semitones,
    tonalityHz: opts.tonalityHz ?? 8000,
    formantSemitones,
    formantCompensation: opts.formantCompensation ?? true,
  });

  stretch.connect(offline.destination);
  const rendered = await offline.startRendering();
  try {
    stretch.disconnect();
  } catch {}
  return rendered;
}
