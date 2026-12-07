declare module 'signalsmith-stretch' {
  export interface StretchScheduleOptions {
    output?: number;
    outputTime?: number;
    active?: boolean;
    input?: number;
    rate?: number;
    semitones?: number;
    tonalityHz?: number;
    formantSemitones?: number;
    formantCompensation?: boolean;
    formantBaseHz?: number;
    loopStart?: number;
    loopEnd?: number;
  }

  export interface StretchConfigOptions {
    preset?: 'default' | 'cheaper';
    blockMs?: number;
    intervalMs?: number;
    splitComputation?: boolean;
  }

  export interface StretchNode extends AudioWorkletNode {
    inputTime: number;
    configure(config: StretchConfigOptions): Promise<void>;
    latency(): Promise<number>;
    setUpdateInterval(seconds: number, callback: (inputTime: number) => void): Promise<void>;
    stop(when?: number): Promise<void>;
    start(
      when?: number | StretchScheduleOptions,
      offset?: number,
      duration?: number,
      rate?: number,
      semitones?: number,
    ): Promise<void>;
    schedule(obj: StretchScheduleOptions, adjustPrevious?: boolean): Promise<void>;
    addBuffers(sampleBuffers: Float32Array[] | Float32Array): Promise<number>;
    dropBuffers(toSeconds?: number): Promise<{ start: number; end: number }>;
  }

  type SignalsmithStretchFactory = (
    audioContext: BaseAudioContext,
    channelOptions?: AudioWorkletNodeOptions,
  ) => Promise<StretchNode>;

  const SignalsmithStretch: SignalsmithStretchFactory;
  export default SignalsmithStretch;
}
