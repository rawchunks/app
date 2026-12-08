import { decodeAudioBuffer, encodeWavBuffer, resampleMono, wavBufferToDataUrl } from './decode';

export interface RecordingResult {
  blob: Blob;
  wavBlob: Blob;
  buffer: AudioBuffer;
  dataUrl: string;
  durationSec: number;
}

export interface MicRecorder {
  stop: () => Promise<RecordingResult | null>;
  cancel: () => void;
}

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type));
}

function mixToMono(buffer: AudioBuffer): Float32Array {
  const length = buffer.length;
  const numChannels = buffer.numberOfChannels;
  if (numChannels <= 1) return buffer.getChannelData(0);
  const mono = new Float32Array(length);
  for (let ch = 0; ch < numChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      mono[i] += data[i] / numChannels;
    }
  }
  return mono;
}

/**
 * Modern MediaRecorder + Web Audio decodeAudioData microphone capture.
 * Replaces legacy ScriptProcessorNode recording with zero main-thread audio callbacks.
 */
export async function startMicRecording(options: {
  maxSeconds?: number;
  targetSampleRate?: number;
  onElapsed?: (seconds: number) => void;
  onLevel?: (level: number) => void;
  onAutoStop?: (result: RecordingResult | null) => void;
} = {}): Promise<MicRecorder> {
  const { maxSeconds = 30, targetSampleRate = 16000, onElapsed, onLevel, onAutoStop } = options;

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
    },
  });

  const mimeType = pickRecorderMimeType();
  const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  const chunks: Blob[] = [];
  let finished = false;
  let cancelled = false;
  let stopPromise: Promise<RecordingResult | null> | null = null;

  let meterCtx: AudioContext | null = null;
  let meterTimer: number | null = null;
  if (onLevel && typeof window !== 'undefined') {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      try {
        meterCtx = new AudioCtx();
        const source = meterCtx.createMediaStreamSource(stream);
        const analyser = meterCtx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        meterTimer = window.setInterval(() => {
          if (finished || cancelled) return;
          analyser.getFloatTimeDomainData(samples);
          let sumSq = 0;
          for (let i = 0; i < samples.length; i++) {
            sumSq += samples[i] * samples[i];
          }
          const rms = Math.sqrt(sumSq / samples.length);
          onLevel(Math.min(1, rms * 4));
        }, 80);
      } catch {
        meterCtx = null;
      }
    }
  }

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const startedAt = Date.now();
  const timer = window.setInterval(() => {
    const elapsed = Math.floor((Date.now() - startedAt) / 1000);
    onElapsed?.(elapsed);
    if (elapsed >= maxSeconds && !finished) {
      void stop().then((res) => onAutoStop?.(res));
    }
  }, 250);

  const cleanup = () => {
    window.clearInterval(timer);
    if (meterTimer !== null) {
      window.clearInterval(meterTimer);
      meterTimer = null;
    }
    if (meterCtx) {
      void meterCtx.close().catch(() => {});
      meterCtx = null;
    }
    stream.getTracks().forEach((track) => track.stop());
  };

  const stop = (): Promise<RecordingResult | null> => {
    if (stopPromise) return stopPromise;
    finished = true;
    stopPromise = new Promise<RecordingResult | null>((resolve) => {
      const finalize = async () => {
        cleanup();
        if (cancelled || chunks.length === 0) {
          resolve(null);
          return;
        }
        try {
          const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' });
          const rawBuffer = await blob.arrayBuffer();
          const buffer = await decodeAudioBuffer(rawBuffer);
          const mono = mixToMono(buffer);
          const resampled = resampleMono([mono], buffer.sampleRate || 44100, targetSampleRate);
          const wavBuffer = encodeWavBuffer([resampled], targetSampleRate, resampled.length, false);
          const wavBlob = new Blob([wavBuffer], { type: 'audio/wav' });
          const dataUrl = wavBufferToDataUrl(wavBuffer);
          const durationSec = Math.max(1, Math.round(resampled.length / targetSampleRate));
          resolve({ blob, wavBlob, buffer, dataUrl, durationSec });
        } catch {
          resolve(null);
        }
      };

      if (recorder.state === 'inactive') {
        void finalize();
      } else {
        recorder.onstop = () => {
          void finalize();
        };
        try {
          recorder.stop();
        } catch {
          void finalize();
        }
      }
    });
    return stopPromise;
  };

  const cancel = () => {
    cancelled = true;
    finished = true;
    cleanup();
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Ignore stop error on cancelled recorder
      }
    }
  };

  recorder.start(250);

  return { stop, cancel };
}
