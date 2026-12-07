import { vi } from 'vitest';

(globalThis as Record<string, unknown>).window ??= globalThis;
(globalThis as Record<string, unknown>).AudioContext ??= class {};

export type ScheduleCallback = (time: number) => void;

export const toneEvents: string[] = [];
export const scheduledRepeats = new Map<number, ScheduleCallback>();
export const scheduledOnce = new Map<number, ScheduleCallback>();
let nextScheduleId = 1;

export class MockParam {
  value: number;
  private onRamp?: (val: number) => void;

  constructor(init = 0, onRamp?: (val: number) => void) {
    this.value = init;
    this.onRamp = onRamp;
  }

  rampTo = vi.fn((val: number) => {
    this.value = val;
    this.onRamp?.(val);
  });

  setValueAtTime = vi.fn((val: number) => {
    this.value = val;
  });

  linearRampToValueAtTime = vi.fn((val: number) => {
    this.value = val;
  });

  cancelScheduledValues = vi.fn();
}

export class MockAudioNode {
  disposed = false;
  connect = vi.fn().mockReturnThis();
  disconnect = vi.fn();
  chain = vi.fn().mockReturnThis();
  toDestination = vi.fn().mockReturnThis();
  dispose = vi.fn(() => {
    this.disposed = true;
  });
}

// Models Tone.Volume's real quirk: calling volume.rampTo() clears mute = false.
export class MockVolume extends MockAudioNode {
  private _mute = false;
  volume: MockParam;

  constructor(init = 0) {
    super();
    this.volume = new MockParam(init, () => {
      toneEvents.push('rampTo');
      this._mute = false;
    });
  }

  get mute(): boolean {
    return this._mute;
  }

  set mute(next: boolean) {
    toneEvents.push(`mute:${next}`);
    this._mute = next;
  }
}

export class MockGain extends MockAudioNode {
  gain: MockParam;
  constructor(val = 1) {
    super();
    this.gain = new MockParam(val);
  }
}

export class MockPanner extends MockAudioNode {
  pan: MockParam;
  constructor(val = 0) {
    super();
    this.pan = new MockParam(val);
  }
}

export class MockPanner3D extends MockAudioNode {
  positionX: MockParam;
  positionY: MockParam;
  positionZ: MockParam;
  panningModel: string;

  constructor(opts?: { positionX?: number; positionY?: number; positionZ?: number; panningModel?: string }) {
    super();
    this.positionX = new MockParam(opts?.positionX ?? 0);
    this.positionY = new MockParam(opts?.positionY ?? 0);
    this.positionZ = new MockParam(opts?.positionZ ?? -1);
    this.panningModel = opts?.panningModel ?? 'HRTF';
  }

  setPosition = vi.fn((x: number, y: number, z: number) => {
    this.positionX.value = x;
    this.positionY.value = y;
    this.positionZ.value = z;
  });
}

export class MockEQ3 extends MockAudioNode {
  low: MockParam;
  mid: MockParam;
  high: MockParam;

  constructor(opts?: { low?: number; mid?: number; high?: number }) {
    super();
    this.low = new MockParam(opts?.low ?? 0);
    this.mid = new MockParam(opts?.mid ?? 0);
    this.high = new MockParam(opts?.high ?? 0);
  }
}

export class MockFilter extends MockAudioNode {
  frequency: MockParam;
  Q: MockParam;
  type: string;

  constructor(opts?: { frequency?: number; Q?: number; type?: string }) {
    super();
    this.frequency = new MockParam(opts?.frequency ?? 1000);
    this.Q = new MockParam(opts?.Q ?? 1);
    this.type = opts?.type ?? 'lowpass';
  }
}

export class MockDistortion extends MockAudioNode {
  distortion: number;
  wet: MockParam;

  constructor(opts?: { distortion?: number; wet?: number }) {
    super();
    this.distortion = opts?.distortion ?? 0;
    this.wet = new MockParam(opts?.wet ?? 0);
  }
}

export class MockChorus extends MockAudioNode {
  frequency: MockParam;
  depth: number;
  wet: MockParam;

  constructor(opts?: { frequency?: number; depth?: number; wet?: number }) {
    super();
    this.frequency = new MockParam(opts?.frequency ?? 1.5);
    this.depth = opts?.depth ?? 0.7;
    this.wet = new MockParam(opts?.wet ?? 0);
  }
}

export class MockFeedbackDelay extends MockAudioNode {
  delayTime: MockParam;
  feedback: MockParam;
  wet: MockParam;

  constructor(opts?: { delayTime?: number; feedback?: number; wet?: number }) {
    super();
    this.delayTime = new MockParam(opts?.delayTime ?? 0.25);
    this.feedback = new MockParam(opts?.feedback ?? 0.25);
    this.wet = new MockParam(opts?.wet ?? 0);
  }
}

export class MockReverb extends MockAudioNode {
  decay: number;
  wet: MockParam;
  ready = Promise.resolve();

  constructor(opts?: { decay?: number; wet?: number }) {
    super();
    this.decay = opts?.decay ?? 2;
    this.wet = new MockParam(opts?.wet ?? 0);
  }
}

export class MockCompressor extends MockAudioNode {
  threshold: MockParam;
  ratio: MockParam;
  attack: MockParam;
  release: MockParam;

  constructor(opts?: { threshold?: number; ratio?: number; attack?: number; release?: number }) {
    super();
    this.threshold = new MockParam(opts?.threshold ?? -24);
    this.ratio = new MockParam(opts?.ratio ?? 4);
    this.attack = new MockParam(opts?.attack ?? 0.01);
    this.release = new MockParam(opts?.release ?? 0.25);
  }
}

export class MockLimiter extends MockAudioNode {
  threshold: MockParam;
  constructor(val = -1) {
    super();
    this.threshold = new MockParam(val);
  }
}

export class MockPolySynth extends MockAudioNode {
  triggerAttackRelease = vi.fn();
  releaseAll = vi.fn();
  set = vi.fn();
}

export class MockSynth extends MockAudioNode {}

export class MockMembraneSynth extends MockAudioNode {
  triggerAttackRelease = vi.fn();
}

export class MockNoiseSynth extends MockAudioNode {
  triggerAttackRelease = vi.fn();
}

export class MockMetalSynth extends MockAudioNode {
  triggerAttackRelease = vi.fn();
}

export class MockPlayer extends MockAudioNode {
  url: string;
  loaded = true;
  buffer = {
    loaded: true,
    duration: 10,
    set: vi.fn(),
    get: vi.fn(() => undefined),
  };
  _activeSources = new Set<unknown>();
  load = vi.fn().mockResolvedValue(undefined);
  sync = vi.fn().mockReturnThis();
  unsync = vi.fn().mockReturnThis();
  start = vi.fn();
  stop = vi.fn();

  constructor(opts?: { url?: string; onload?: () => void }) {
    super();
    this.url = opts?.url ?? '';
    if (opts?.onload) {
      setTimeout(() => opts.onload?.(), 0);
    }
  }
}

export class MockMeter extends MockAudioNode {
  getValue = vi.fn(() => -12);
}

export const transportMock = {
  state: 'stopped' as 'stopped' | 'started' | 'paused',
  seconds: 0,
  PPQ: 192,
  getTicksAtTime: (time: number) => Math.round(time / 0.125) * 48,
  bpm: { value: 120, rampTo: vi.fn() },
  loop: false,
  loopStart: 0,
  loopEnd: 30,
  start: vi.fn(() => {
    transportMock.state = 'started';
    return transportMock;
  }),
  pause: vi.fn(() => {
    transportMock.state = 'paused';
    return transportMock;
  }),
  stop: vi.fn(() => {
    transportMock.state = 'stopped';
    transportMock.seconds = 0;
    return transportMock;
  }),
  cancel: vi.fn(() => {
    scheduledRepeats.clear();
    scheduledOnce.clear();
    return transportMock;
  }),
  schedule: vi.fn((fn: ScheduleCallback) => {
    const id = nextScheduleId++;
    scheduledOnce.set(id, fn);
    return id;
  }),
  scheduleRepeat: vi.fn((fn: ScheduleCallback) => {
    const id = nextScheduleId++;
    scheduledRepeats.set(id, fn);
    return id;
  }),
  scheduleOnce: vi.fn((fn: ScheduleCallback) => {
    const id = nextScheduleId++;
    scheduledOnce.set(id, fn);
    return id;
  }),
  clear: vi.fn((id: number) => {
    scheduledRepeats.delete(id);
    scheduledOnce.delete(id);
  }),
};

export const toneMock = {
  start: vi.fn().mockResolvedValue(undefined),
  gainToDb: (gain: number) => (gain > 0 ? 20 * Math.log10(gain) : -100),
  dbToGain: (db: number) => Math.pow(10, db / 20),
  now: () => 0,
  Time: (val: number | string) => ({
    toSeconds: () => (typeof val === 'number' ? val : 0.25),
  }),
  getContext: () => ({
    state: 'running',
    resume: vi.fn().mockResolvedValue(undefined),
    rawContext: {},
  }),
  getDestination: () => ({ mute: false }),
  getTransport: () => transportMock,
  getDraw: () => ({ schedule: (fn: () => void) => fn() }),
  Gain: MockGain,
  Volume: MockVolume,
  Panner: MockPanner,
  Panner3D: MockPanner3D,
  EQ3: MockEQ3,
  Filter: MockFilter,
  Distortion: MockDistortion,
  Chorus: MockChorus,
  FeedbackDelay: MockFeedbackDelay,
  Reverb: MockReverb,
  Compressor: MockCompressor,
  Limiter: MockLimiter,
  PolySynth: MockPolySynth,
  Synth: MockSynth,
  MembraneSynth: MockMembraneSynth,
  NoiseSynth: MockNoiseSynth,
  MetalSynth: MockMetalSynth,
  Player: MockPlayer,
  Meter: MockMeter,
};

export function resetToneMock(): void {
  toneEvents.length = 0;
  scheduledRepeats.clear();
  scheduledOnce.clear();
  nextScheduleId = 1;
  transportMock.state = 'stopped';
  transportMock.seconds = 0;
  transportMock.loop = false;
  transportMock.loopStart = 0;
  transportMock.loopEnd = 30;
  transportMock.bpm.value = 120;
  transportMock.start.mockClear();
  transportMock.pause.mockClear();
  transportMock.stop.mockClear();
  transportMock.cancel.mockClear();
  transportMock.schedule.mockClear();
  transportMock.scheduleRepeat.mockClear();
  transportMock.scheduleOnce.mockClear();
  transportMock.clear.mockClear();
}
