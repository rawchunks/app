// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPeakMemoryCaches,
  extractPeaksFromBuffer,
  extractBipolarPeaksFromUrl,
  readPeaks,
  seedResolvedPeaks,
} from '../../src/lib/audio/peaks';
import { opfsStore } from '../../src/lib/daw/worker/pool';
import { clearMemoryAudioCaches } from '../../src/lib/audio/fetch';
import { synthesizeStrudelBipolarPeaks, synthesizeTrackLayerPeaks } from '../../src/lib/daw/strudel/peaks';
import { DEFAULT_FX, type DAWTrack } from '../../src/lib/daw/types';

class MockAudioBuffer {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  duration: number;
  private _data: Float32Array;

  constructor(channels: number, length: number, sampleRate: number, data?: Float32Array) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._data = data || new Float32Array(length);
  }

  getChannelData(_channel: number) {
    return this._data;
  }
}

class MockAudioContext {
  state = 'running';
  decodeAudioData(
    buffer: ArrayBuffer,
    onSuccess?: (decoded: MockAudioBuffer) => void,
    onError?: (err: Error) => void,
  ): Promise<MockAudioBuffer | null> {
    const arr = new Uint8Array(buffer);
    const str = String.fromCharCode(...arr.slice(0, 20));
    if (str.includes('CORRUPT') || str.includes('<html>')) {
      const err = new Error('Unable to decode audio data');
      if (onError) {
        onError(err);
        return Promise.resolve(null);
      }
      return Promise.reject(err);
    }
    const len = 44100;
    const channel = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      channel[i] = Math.sin((i / 44100) * 440 * 2 * Math.PI) * (i / len);
    }
    const decoded = new MockAudioBuffer(1, len, 44100, channel);
    onSuccess?.(decoded);
    return Promise.resolve(decoded);
  }

  close() {
    this.state = 'closed';
    return Promise.resolve();
  }
}

describe('Audio & Synth Peak Extraction', () => {
  beforeEach(() => {
    clearMemoryAudioCaches();
    (globalThis as Record<string, unknown>).AudioContext = MockAudioContext;
    (globalThis as Record<string, unknown>).OfflineAudioContext = MockAudioContext;
    (globalThis as Record<string, unknown>).window = {
      AudioContext: MockAudioContext,
      OfflineAudioContext: MockAudioContext,
    };

    (globalThis as Record<string, unknown>).fetch = async (url: string) => {
      if (url === 'https://valid.example.com/audio.mp3') {
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          arrayBuffer: async () => encoder.encode('VALID_AUDIO_DATA_HEADER').buffer,
        };
      }
      if (url === 'https://corrupt.example.com/corrupt.mp3') {
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          arrayBuffer: async () => encoder.encode('CORRUPT_DATA_HEADER').buffer,
        };
      }
      if (url === 'https://html404.example.com/notfound') {
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          arrayBuffer: async () => encoder.encode('<html>404 Not Found</html>').buffer,
        };
      }
      if (url === 'https://error404.example.com/notfound') {
        return {
          ok: false,
          status: 404,
          statusText: 'Not Found',
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      if (url === 'https://network-error.example.com/fail') {
        throw new Error('Network fetch failed');
      }
      return {
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
  });

  it('extracts audio peaks from buffers and URLs with bounds and error validation', async () => {
    const dummyChannel = new Float32Array(1000);
    for (let i = 0; i < 1000; i++) dummyChannel[i] = i / 1000;
    const buf = new MockAudioBuffer(1, 1000, 44100, dummyChannel) as unknown as AudioBuffer;

    const p1 = extractPeaksFromBuffer(buf, 10);
    expect(p1.length).toBe(10);
    expect(p1[9]).toBeGreaterThan(0.95);

    expect(() => extractPeaksFromBuffer(buf, -5)).toThrow('Invalid waveform range');

    const pValid = await extractBipolarPeaksFromUrl('https://valid.example.com/audio.mp3', 20);
    expect(pValid.bins).toBe(20);
    expect(Array.from(pValid.maxs).some((v) => v > 0.1)).toBe(true);

    await expect(extractBipolarPeaksFromUrl('', 15)).rejects.toThrow('Audio source is required');
    await expect(extractBipolarPeaksFromUrl('https://error404.example.com/notfound', 15)).rejects.toThrow();
    await expect(extractBipolarPeaksFromUrl('https://html404.example.com/notfound', 15)).rejects.toThrow();
    await expect(extractBipolarPeaksFromUrl('https://corrupt.example.com/corrupt.mp3', 15)).rejects.toThrow();
  });

  it('synthesizes bipolar spectral peaks and track layer peaks for code, piano, and drum lanes', () => {
    const bipolar = synthesizeStrudelBipolarPeaks('s("bd sd hh cp")', 64, 4);
    expect(bipolar.maxs.length).toBe(64);
    expect(bipolar.mins.length).toBe(64);
    expect(bipolar.low?.length).toBe(64);
    expect(bipolar.mid?.length).toBe(64);
    expect(bipolar.high?.length).toBe(64);

    const baseTrack: DAWTrack = {
      id: 'synth-1',
      name: 'Synth',
      type: 'pianoroll',
      color: '#ff2a85',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: DEFAULT_FX,
      clips: [],
      pianoRollNotes: [{ id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 2, velocity: 0.9 }],
    };

    const pianoPeaks = synthesizeTrackLayerPeaks(baseTrack, 64);
    expect(pianoPeaks).toHaveLength(64);
    expect(pianoPeaks[0]).toBeGreaterThan(0.2);

    const drumPeaks = synthesizeTrackLayerPeaks({
      ...baseTrack,
      id: 'drum-1',
      type: 'sequencer',
      sequencerVoices: [{ name: 'KICK', steps: [true, false, false, false], velocity: [1, 0, 0, 0], muted: false }],
    }, 64);
    expect(drumPeaks).toHaveLength(64);
    expect(drumPeaks[0]).toBeGreaterThan(0.2);

    const codePeaks = synthesizeTrackLayerPeaks({
      ...baseTrack,
      id: 'code-1',
      type: 'strudel',
      strudelCode: 's("bd*4")',
    }, 64);
    expect(codePeaks).toHaveLength(64);
    expect(codePeaks.some((v) => v > 0.2)).toBe(true);
  });

  it('persists peaks to OPFS async storage with zero localStorage writes while keeping fast in-memory cache', async () => {
    clearPeakMemoryCaches();
    const setItemSpy = vi.fn();
    const getItemSpy = vi.fn(() => null);
    const removeItemSpy = vi.fn();
    const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: getItemSpy,
      setItem: setItemSpy,
      removeItem: removeItemSpy,
    };

    const putSpy = vi.spyOn(opfsStore, 'put').mockResolvedValue({
      key: 'peaks:test',
      hash: 'abc',
      packId: 0,
      offset: 0,
      byteLength: 128,
      contentType: 'application/json',
      updatedAt: Date.now(),
    });

    try {
      const url = 'https://valid.example.com/audio.mp3';
      seedResolvedPeaks(url, {
        mins: [-0.4, -0.8, -0.5, -0.2],
        maxs: [0.4, 0.8, 0.5, 0.2],
        rms: [0.25, 0.5, 0.3, 0.12],
        duration: 12.5,
      });

      // Fast synchronous in-memory Map cache hit
      const cached = readPeaks(url, 4);
      expect(cached).not.toBeNull();
      expect(cached!.bins).toBe(4);
      expect(cached!.maxs[1]).toBeCloseTo(0.8, 2);

      // Wait a microtask for dynamic OPFS import + put
      await new Promise((r) => setTimeout(r, 20));
      expect(putSpy).toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(getItemSpy).not.toHaveBeenCalled();
    } finally {
      putSpy.mockRestore();
      if (prevLocalStorage === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        (globalThis as Record<string, unknown>).localStorage = prevLocalStorage;
      }
    }
  });
});
