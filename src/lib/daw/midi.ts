/**
 * Live Web MIDI 1.0 / MPE / CC64 / MIDI Learn / Standard MIDI File (SMF0 & SMF1) Host (`midi.ts`)
 * - Normalizes Web MIDI 1.0 -> 64-bit internal MIDI 2.0 UMP packets
 * - Hot-plug device discovery (`onstatechange`), device selection, channel + MPE per-note
 *   pitch-bend/slide (CC74)/pressure -> `dspHost.pushNote(...)`
 * - Sustain pedal (`CC64`) held-note deferral & clean release
 * - MIDI Learn (`startLearn` / `cancelLearn`) -> syncs `useDawStore` `midiMappings` & drives device params live
 * - Real Standard MIDI File `.mid` SMF0/SMF1 `parseMidiFile(bytes)` & `exportMidiFile(notes, bpm)`
 */

import { SHARP_NOTES } from '../audio/theory';
import { dspHost } from './host';
import { useDawStore } from './store';
import { isSynthPluginDevice, type MidiLearnTarget, type MidiMapping, type PianoRollNote } from './types';
import { wclapHost } from './wclap';

export type UmpKind =
  | 'note_on'
  | 'note_off'
  | 'cc'
  | 'pitch_bend'
  | 'pressure'
  | 'poly_pressure'
  | 'unknown';

export interface UmpPacket {
  word0: number;
  word1: number;
  kind: UmpKind;
  group: number;
  channel: number;
  note?: number;
  velocity?: number; // normalized 0..1 (16-bit precision)
  controller?: number;
  value?: number; // normalized 0..1 or -1..1 for pitch bend (32-bit precision)
  timestamp: number;
}

export interface MidiDeviceInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: string;
}

export interface ParsedMidiFile {
  format: number;
  ticksPerQuarter: number;
  bpm: number;
  notes: PianoRollNote[];
}

export interface MidiLearnOptions {
  min?: number;
  max?: number;
  deviceKind?: string;
  onMapped?: (mapping: MidiMapping) => void;
}

export type MidiInstrumentKind = 'synth' | 'drums' | 'sampler' | 'wclap';

export interface MidiStoreBridge {
  setConnectedDevices?: (devices: MidiDeviceInfo[]) => void;
  setLearnTarget?: (target: MidiLearnTarget | null) => void;
  upsertMapping?: (mapping: MidiMapping) => void;
  applyDeviceParam?: (trackId: string, deviceId: string, paramKey: string, value: number) => void;
  getSelectedTrackId?: () => string;
  getTrackInstrumentKind?: (trackId: string) => MidiInstrumentKind | undefined;
  getDeviceKind?: (trackId: string, deviceId: string) => string | undefined;
  getDrumVoiceMix?: (trackId: string, voiceIdx: number) => { muted: boolean; volume: number } | undefined;
}

/**
 * Canonical GM percussion MIDI note (`0..127`) -> 16-voice drum pad index (`0..15`).
 * Exact 1:1 mirror of Rust `Drums::midi_to_voice` (`packages/dsp/crates/core/src/devices/drums.rs`).
 */
export function midiNoteToDrumVoice(note: number): number {
  const pitch = Math.max(0, Math.min(127, Math.round(note)));
  if (pitch < 16) return pitch;
  switch (pitch) {
    case 35:
      return 15; // Acoustic Bass / Sub (Perc 2)
    case 36:
      return 0; // Kick
    case 37:
      return 5; // Rimshot
    case 38:
    case 40:
      return 1; // Snare (Acoustic / Electric)
    case 39:
      return 4; // Hand Clap
    case 41:
    case 43:
      return 6; // Low Tom
    case 42:
    case 44:
      return 2; // Closed / Pedal Hi-Hat
    case 45:
    case 47:
      return 7; // Mid Tom
    case 46:
      return 3; // Open Hi-Hat
    case 48:
    case 50:
      return 8; // High Tom
    case 49:
    case 52:
    case 55:
    case 57:
      return 10; // Crash
    case 51:
    case 53:
    case 59:
      return 9; // Ride
    case 56:
      return 11; // Cowbell
    case 62:
      return 14; // Perc 1
    case 63:
      return 15; // Perc 2
    case 70:
      return 13; // Shaker
    case 75:
      return 12; // Clave
    default:
      return pitch & 15;
  }
}

interface CompiledMidiMapping {
  mapping: MidiMapping;
  isWclap: boolean;
  numericParamId: number;
}

function parseNonNegativeInt(raw: string): number {
  if (!raw || raw.length === 0) return -1;
  let acc = 0;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) return -1;
    acc = acc * 10 + (code - 48);
  }
  return acc;
}

export function encodeUmpNoteOn(
  channel: number,
  note: number,
  velocity: number,
  group = 0,
  timestamp = 0,
): UmpPacket {
  const ch = channel & 0x0f;
  const n = note & 0x7f;
  const vel16 = Math.max(0, Math.min(0xffff, Math.round(velocity * 0xffff)));
  const word0 = ((0x4 << 28) | ((group & 0x0f) << 24) | (0x90 << 16) | (ch << 16) | (n << 8)) >>> 0;
  const word1 = (vel16 << 16) >>> 0;
  return {
    word0,
    word1,
    kind: 'note_on',
    group: group & 0x0f,
    channel: ch,
    note: n,
    velocity: vel16 / 0xffff,
    timestamp,
  };
}

export function encodeUmpNoteOff(
  channel: number,
  note: number,
  velocity = 0,
  group = 0,
  timestamp = 0,
): UmpPacket {
  const ch = channel & 0x0f;
  const n = note & 0x7f;
  const vel16 = Math.max(0, Math.min(0xffff, Math.round(velocity * 0xffff)));
  const word0 = ((0x4 << 28) | ((group & 0x0f) << 24) | (0x80 << 16) | (ch << 16) | (n << 8)) >>> 0;
  const word1 = (vel16 << 16) >>> 0;
  return {
    word0,
    word1,
    kind: 'note_off',
    group: group & 0x0f,
    channel: ch,
    note: n,
    velocity: vel16 / 0xffff,
    timestamp,
  };
}

export function encodeUmpControlChange(
  channel: number,
  controller: number,
  value: number,
  group = 0,
  timestamp = 0,
): UmpPacket {
  const ch = channel & 0x0f;
  const cc = controller & 0x7f;
  const val32 = Math.max(0, Math.min(0xffffffff, Math.round(value * 0xffffffff))) >>> 0;
  const word0 = ((0x4 << 28) | ((group & 0x0f) << 24) | (0xb0 << 16) | (ch << 16) | (cc << 8)) >>> 0;
  return {
    word0,
    word1: val32,
    kind: 'cc',
    group: group & 0x0f,
    channel: ch,
    controller: cc,
    value: val32 / 0xffffffff,
    timestamp,
  };
}

export function encodeUmpPitchBend(
  channel: number,
  bipolar: number,
  group = 0,
  timestamp = 0,
): UmpPacket {
  const ch = channel & 0x0f;
  const clamped = Math.max(-1, Math.min(1, bipolar));
  const val32 = Math.round(((clamped + 1) * 0.5) * 0xffffffff) >>> 0;
  const word0 = ((0x4 << 28) | ((group & 0x0f) << 24) | (0xe0 << 16) | (ch << 16)) >>> 0;
  return {
    word0,
    word1: val32,
    kind: 'pitch_bend',
    group: group & 0x0f,
    channel: ch,
    value: clamped,
    timestamp,
  };
}

export function midi1BytesToUmp(data: Uint8Array, timestamp = 0, group = 0): UmpPacket | null {
  if (!data || data.length === 0) return null;
  const status = data[0];
  const type = status & 0xf0;
  const channel = status & 0x0f;
  const d1 = data[1] ?? 0;
  const d2 = data[2] ?? 0;

  if (type === 0x90) {
    if (d2 === 0) return encodeUmpNoteOff(channel, d1, 0, group, timestamp);
    return encodeUmpNoteOn(channel, d1, d2 / 127, group, timestamp);
  }
  if (type === 0x80) {
    return encodeUmpNoteOff(channel, d1, d2 / 127, group, timestamp);
  }
  if (type === 0xb0) {
    return encodeUmpControlChange(channel, d1, d2 / 127, group, timestamp);
  }
  if (type === 0xe0) {
    const bend14 = ((d2 & 0x7f) << 7) | (d1 & 0x7f);
    const bipolar = (bend14 - 8192) / 8192;
    return encodeUmpPitchBend(channel, bipolar, group, timestamp);
  }
  if (type === 0xd0) {
    const val32 = Math.round((d1 / 127) * 0xffffffff) >>> 0;
    const word0 = ((0x4 << 28) | ((group & 0x0f) << 24) | (0xd0 << 16) | (channel << 16)) >>> 0;
    return { word0, word1: val32, kind: 'pressure', group, channel, value: d1 / 127, timestamp };
  }
  if (type === 0xa0) {
    const val32 = Math.round((d2 / 127) * 0xffffffff) >>> 0;
    const word0 = ((0x4 << 28) | ((group & 0x0f) << 24) | (0xa0 << 16) | (channel << 16) | ((d1 & 0x7f) << 8)) >>> 0;
    return { word0, word1: val32, kind: 'poly_pressure', group, channel, note: d1 & 0x7f, value: d2 / 127, timestamp };
  }
  return null;
}

export function decodeUmp(word0: number, word1: number, timestamp = 0): UmpPacket {
  const group = (word0 >>> 24) & 0x0f;
  const status = (word0 >>> 16) & 0xf0;
  const channel = (word0 >>> 16) & 0x0f;
  const index = (word0 >>> 8) & 0x7f;

  if (status === 0x90) {
    const vel16 = (word1 >>> 16) & 0xffff;
    return { word0, word1, kind: 'note_on', group, channel, note: index, velocity: vel16 / 0xffff, timestamp };
  }
  if (status === 0x80) {
    const vel16 = (word1 >>> 16) & 0xffff;
    return { word0, word1, kind: 'note_off', group, channel, note: index, velocity: vel16 / 0xffff, timestamp };
  }
  if (status === 0xb0) {
    return { word0, word1, kind: 'cc', group, channel, controller: index, value: (word1 >>> 0) / 0xffffffff, timestamp };
  }
  if (status === 0xe0) {
    const bipolar = ((word1 >>> 0) / 0xffffffff) * 2 - 1;
    return { word0, word1, kind: 'pitch_bend', group, channel, value: bipolar, timestamp };
  }
  if (status === 0xd0) {
    return { word0, word1, kind: 'pressure', group, channel, value: (word1 >>> 0) / 0xffffffff, timestamp };
  }
  if (status === 0xa0) {
    return { word0, word1, kind: 'poly_pressure', group, channel, note: index, value: (word1 >>> 0) / 0xffffffff, timestamp };
  }
  return { word0, word1, kind: 'unknown', group, channel, timestamp };
}

function midiToPitchName(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const pc = clamped % 12;
  const oct = Math.floor(clamped / 12) - 1;
  return `${SHARP_NOTES[pc]}${oct}`;
}

function writeVlq(out: number[], value: number): void {
  let v = Math.max(0, Math.round(value));
  const bytes: number[] = [v & 0x7f];
  v >>>= 7;
  while (v > 0) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  for (let i = bytes.length - 1; i >= 0; i--) {
    out.push(bytes[i]);
  }
}

/**
 * Parses a Standard MIDI File (`.mid`, SMF0 or SMF1) into `PianoRollNote[]`
 * (using 16th-note step units matching `PianoRollNote.startTime` / `duration`).
 */
export function parseMidiFile(input: Uint8Array | ArrayBuffer): ParsedMidiFile {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 14) {
    throw new Error('Invalid MIDI file: header too short');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic =
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== 'MThd') {
    throw new Error('Invalid MIDI file: missing MThd header');
  }
  const headerLen = dv.getUint32(4, false);
  const format = dv.getUint16(8, false);
  const numTracks = dv.getUint16(10, false);
  const rawDivision = dv.getUint16(12, false);
  const ticksPerQuarter = (rawDivision & 0x8000) === 0 ? Math.max(1, rawDivision) : 480;

  let bpm = 120;
  let tempoFound = false;
  const collectedNotes: Array<{
    midi: number;
    startTick: number;
    endTick: number;
    velocity: number;
  }> = [];

  let cursor = 8 + headerLen;
  let tracksRead = 0;

  while (cursor + 8 <= bytes.byteLength && tracksRead < numTracks) {
    const chunkId = String.fromCharCode(
      bytes[cursor],
      bytes[cursor + 1],
      bytes[cursor + 2],
      bytes[cursor + 3],
    );
    const chunkLen = dv.getUint32(cursor + 4, false);
    const chunkStart = cursor + 8;
    const chunkEnd = Math.min(bytes.byteLength, chunkStart + chunkLen);
    cursor = chunkEnd;

    if (chunkId !== 'MTrk') continue;
    tracksRead += 1;

    let pos = chunkStart;
    let absTick = 0;
    let runningStatus = 0;
    const activeNotes = new Map<number, Array<{ startTick: number; velocity: number }>>();

    const readVlq = (): number => {
      let val = 0;
      for (let i = 0; i < 4 && pos < chunkEnd; i++) {
        const b = bytes[pos++];
        val = (val << 7) | (b & 0x7f);
        if ((b & 0x80) === 0) break;
      }
      return val;
    };

    while (pos < chunkEnd) {
      absTick += readVlq();
      if (pos >= chunkEnd) break;

      let status = bytes[pos];
      if ((status & 0x80) !== 0) {
        pos++;
        if (status < 0xf0) runningStatus = status;
      } else {
        status = runningStatus;
      }

      if (status === 0xff) {
        // Meta event
        if (pos >= chunkEnd) break;
        const metaType = bytes[pos++];
        const metaLen = readVlq();
        if (metaType === 0x51 && metaLen === 3 && pos + 3 <= chunkEnd && !tempoFound) {
          const usPerQuarter = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
          if (usPerQuarter > 0) {
            bpm = Math.max(20, Math.min(360, Number((60_000_000 / usPerQuarter).toFixed(2))));
            tempoFound = true;
          }
        }
        pos = Math.min(chunkEnd, pos + metaLen);
        if (metaType === 0x2f) break;
        continue;
      }

      if (status === 0xf0 || status === 0xf7) {
        // SysEx event
        const syxLen = readVlq();
        pos = Math.min(chunkEnd, pos + syxLen);
        continue;
      }

      const type = status & 0xf0;
      const channel = status & 0x0f;

      if (type === 0xc0 || type === 0xd0) {
        pos = Math.min(chunkEnd, pos + 1);
        continue;
      }

      if (pos + 2 > chunkEnd) break;
      const d1 = bytes[pos++];
      const d2 = bytes[pos++];

      if (type === 0x90 && d2 > 0) {
        const key = (channel << 8) | (d1 & 0x7f);
        let stack = activeNotes.get(key);
        if (!stack) {
          stack = [];
          activeNotes.set(key, stack);
        }
        stack.push({ startTick: absTick, velocity: d2 / 127 });
      } else if (type === 0x80 || (type === 0x90 && d2 === 0)) {
        const key = (channel << 8) | (d1 & 0x7f);
        const stack = activeNotes.get(key);
        const started = stack?.shift();
        if (started) {
          collectedNotes.push({
            midi: d1 & 0x7f,
            startTick: started.startTick,
            endTick: Math.max(started.startTick + 1, absTick),
            velocity: started.velocity,
          });
        }
      }
    }

    // Close any unclosed notes at track end
    for (const [key, stack] of activeNotes.entries()) {
      const midi = key & 0x7f;
      for (const started of stack) {
        collectedNotes.push({
          midi,
          startTick: started.startTick,
          endTick: Math.max(started.startTick + ticksPerQuarter / 4, absTick),
          velocity: started.velocity,
        });
      }
    }
  }

  const ticksPer16th = ticksPerQuarter / 4;
  collectedNotes.sort((a, b) => a.startTick - b.startTick || a.midi - b.midi);
  const notes: PianoRollNote[] = collectedNotes.map((n, idx) => ({
    id: `mid-${idx}-${n.midi}-${n.startTick}`,
    pitch: midiToPitchName(n.midi),
    midi: n.midi,
    startTime: Number((n.startTick / ticksPer16th).toFixed(4)),
    duration: Math.max(0.0625, Number(((n.endTick - n.startTick) / ticksPer16th).toFixed(4))),
    velocity: Number(Math.max(0.01, Math.min(1, n.velocity)).toFixed(4)),
  }));

  return { format, ticksPerQuarter, bpm, notes };
}

/**
 * Exports `PianoRollNote[]` (in 16th-note step units) to a spec-accurate SMF0 `.mid` binary.
 */
export function exportMidiFile(
  notes: ReadonlyArray<Pick<PianoRollNote, 'midi' | 'startTime' | 'duration' | 'velocity'>>,
  bpm = 120,
  ticksPerQuarter = 480,
): Uint8Array {
  const safeBpm = Math.max(20, Math.min(360, Number.isFinite(bpm) ? bpm : 120));
  const tpq = Math.max(24, Math.min(32767, Math.round(ticksPerQuarter)));
  const ticksPer16th = tpq / 4;
  const usPerQuarter = Math.round(60_000_000 / safeBpm);

  interface RawMidiEvent {
    tick: number;
    order: number; // noteOff before noteOn at identical tick
    bytes: number[];
  }

  const events: RawMidiEvent[] = [
    {
      tick: 0,
      order: 0,
      bytes: [
        0xff,
        0x51,
        0x03,
        (usPerQuarter >> 16) & 0xff,
        (usPerQuarter >> 8) & 0xff,
        usPerQuarter & 0xff,
      ],
    },
  ];

  for (const n of notes) {
    const midi = Math.max(0, Math.min(127, Math.round(n.midi)));
    const startTick = Math.max(0, Math.round((Number(n.startTime) || 0) * ticksPer16th));
    const durTicks = Math.max(1, Math.round(Math.max(0.0625, Number(n.duration) || 1) * ticksPer16th));
    const vel = Math.max(1, Math.min(127, Math.round((Number.isFinite(n.velocity) ? n.velocity : 0.8) * 127)));
    events.push({ tick: startTick, order: 2, bytes: [0x90, midi, vel] });
    events.push({ tick: startTick + durTicks, order: 1, bytes: [0x80, midi, 0] });
  }

  events.sort((a, b) => a.tick - b.tick || a.order - b.order);

  const trackData: number[] = [];
  let prevTick = 0;
  for (const ev of events) {
    const delta = Math.max(0, ev.tick - prevTick);
    prevTick = ev.tick;
    writeVlq(trackData, delta);
    for (let i = 0; i < ev.bytes.length; i++) {
      trackData.push(ev.bytes[i]);
    }
  }
  // End of track
  writeVlq(trackData, 0);
  trackData.push(0xff, 0x2f, 0x00);

  const totalLen = 14 + 8 + trackData.length;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);

  // MThd
  out.set([0x4d, 0x54, 0x68, 0x64], 0);
  dv.setUint32(4, 6, false);
  dv.setUint16(8, 0, false); // SMF format 0
  dv.setUint16(10, 1, false); // 1 track
  dv.setUint16(12, tpq, false);

  // MTrk
  out.set([0x4d, 0x54, 0x72, 0x6b], 14);
  dv.setUint32(18, trackData.length, false);
  out.set(trackData, 22);

  return out;
}

export class MidiHost {
  private access: MIDIAccess | null = null;
  private listeners = new Set<(packet: UmpPacket) => void>();
  private drumAudioListeners = new Set<(packet: UmpPacket) => void>();
  private deviceListeners = new Set<(devices: MidiDeviceInfo[]) => void>();
  private mappedParamListeners = new Set<
    (mapping: MidiMapping, value: number, normalized: number) => void
  >();
  private activeInputs = new Map<string, MIDIInput>();
  private selectedDeviceId: string | null = null;
  private targetTrackId = 'master';
  private lastActiveTrackId: string | null = null;
  private mpeEnabled = true;
  private pitchBendRange = 48;

  // 60-second Retrospective MIDI Capture ring buffer (timestampMs, kind, channel, pitch, velocity)
  private retroRing: Array<{
    tsMs: number;
    kind: 'on' | 'off';
    channel: number;
    pitch: number;
    velocity: number;
    pitchBend: number;
    slide: number;
    pressure: number;
  }> = [];

  // Per-channel MPE expression + CC64 sustain state
  private channelPitchBend = new Float32Array(16);
  private channelSlide = new Float32Array(16).fill(0.5);
  private channelPressure = new Float32Array(16);
  private sustainPedal = new Uint8Array(16);
  private activeChannelNotes = Array.from({ length: 16 }, () => new Set<number>());
  private sustainedChannelNotes = Array.from({ length: 16 }, () => new Set<number>());

  // MIDI Learn + pre-compiled CC mappings (zero hot-path string allocation)
  private learnState: {
    target: MidiLearnTarget;
    min: number;
    max: number;
    deviceKind?: string;
    onMapped?: (mapping: MidiMapping) => void;
  } | null = null;
  private mappings: MidiMapping[] = [];
  private compiledMappings: CompiledMidiMapping[] = [];
  private storeBridge: MidiStoreBridge | null = null;

  public connectStore(bridge: MidiStoreBridge | null): void {
    this.storeBridge = bridge;
    this.recompileMappings();
  }

  private resolveIsWclapDevice(trackId: string, deviceId: string, explicitKind?: string): boolean {
    if (explicitKind === 'wclap') return true;
    if (explicitKind && explicitKind !== 'wclap') return false;
    const bridgeKind = this.storeBridge?.getDeviceKind?.(trackId, deviceId);
    if (bridgeKind === 'wclap') return true;
    if (bridgeKind && bridgeKind !== 'wclap') return false;
    return Boolean(wclapHost.getInstance(deviceId));
  }

  private compileMapping(mapping: MidiMapping, explicitKind?: string): CompiledMidiMapping {
    const isWclap = this.resolveIsWclapDevice(mapping.trackId, mapping.deviceId, explicitKind);
    const numericParamId = isWclap ? parseNonNegativeInt(mapping.paramKey) : -1;
    return { mapping, isWclap, numericParamId };
  }

  private recompileMappings(): void {
    this.compiledMappings = this.mappings.map((m) => this.compileMapping(m));
  }

  private ensureDefaultStoreBridge(): void {
    if (this.storeBridge) return;
    this.storeBridge = {
      setConnectedDevices: (devices) => useDawStore.getState().setMidiConnectedDevices(devices),
      setLearnTarget: (target) => useDawStore.getState().setMidiLearnTarget(target),
      upsertMapping: (mapping) => useDawStore.getState().upsertMidiMapping(mapping),
      applyDeviceParam: (trackId, deviceId, paramKey, value) => {
        useDawStore
          .getState()
          .updateTrackDevice(trackId, deviceId, { params: { [paramKey]: value } });
      },
      getSelectedTrackId: () => useDawStore.getState().selectedTrackId || 'master',
      getTrackInstrumentKind: (trackId) => {
        const track = useDawStore.getState().tracks.find((t) => t.id === trackId);
        if (!track) return undefined;
        if (
          track.devices?.some(
            (d) =>
              d.kind === 'wclap' &&
              d.enabled &&
              !d.bypassed &&
              (wclapHost.canReceiveNotes(d.id) || isSynthPluginDevice(d)),
          )
        ) {
          return 'wclap';
        }
        if (track.instrumentKind === 'drums' || track.type === 'sequencer') return 'drums';
        if (track.instrumentKind === 'sampler') return 'sampler';
        if (track.instrumentKind === 'keys' || track.type === 'pianoroll') return 'synth';
        const instDev = track.devices?.find(
          (d) => (d.kind === 'drums' || d.kind === 'sampler') && d.enabled && !d.bypassed,
        );
        return instDev ? (instDev.kind as MidiInstrumentKind) : undefined;
      },
      getDeviceKind: (trackId, deviceId) => {
        const track = useDawStore.getState().tracks.find((t) => t.id === trackId);
        return track?.devices?.find((d) => d.id === deviceId)?.kind;
      },
      getDrumVoiceMix: (trackId, voiceIdx) => {
        const track = useDawStore.getState().tracks.find((t) => t.id === trackId);
        const voices = track?.drumPattern ?? track?.sequencerVoices;
        const v = voices?.[voiceIdx];
        if (!v) return undefined;
        return {
          muted: Boolean(v.muted),
          volume: typeof v.volume === 'number' && Number.isFinite(v.volume) ? v.volume : 1,
        };
      },
    };
    const cur = useDawStore.getState();
    if (cur.midiMappings.length > 0 && this.mappings.length === 0) {
      this.mappings = cur.midiMappings.map((m) => ({ ...m }));
    }
    this.recompileMappings();
  }

  public async init(): Promise<boolean> {
    this.ensureDefaultStoreBridge();
    if (this.access) {
      this.syncConnectedInputs();
      return true;
    }
    if (typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') {
      return false;
    }
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      this.syncConnectedInputs();
      this.access.onstatechange = () => {
        this.syncConnectedInputs();
      };
      return true;
    } catch (err) {
      console.warn('[midi] requestMIDIAccess failed:', err);
      return false;
    }
  }

  private syncConnectedInputs(): void {
    if (!this.access) return;
    const seen = new Set<string>();
    this.access.inputs.forEach((input) => {
      seen.add(input.id);
      if (!this.activeInputs.has(input.id)) {
        this.activeInputs.set(input.id, input);
        input.onmidimessage = (ev: MIDIMessageEvent) => {
          if (!ev.data) return;
          this.ingestMidi1Bytes(ev.data, input.id, ev.timeStamp);
        };
      }
    });
    for (const [id, input] of [...this.activeInputs.entries()]) {
      if (!seen.has(id)) {
        input.onmidimessage = null;
        this.activeInputs.delete(id);
      }
    }
    if (this.selectedDeviceId && !seen.has(this.selectedDeviceId)) {
      this.selectedDeviceId = null;
    }
    const devices = this.getDevices();
    this.storeBridge?.setConnectedDevices?.(devices);
    for (const listener of this.deviceListeners) {
      try {
        listener(devices);
      } catch (err) {
        console.warn('[midi] device listener error:', err);
      }
    }
  }

  public getDevices(): MidiDeviceInfo[] {
    if (!this.access) return [];
    const out: MidiDeviceInfo[] = [];
    this.access.inputs.forEach((input) => {
      if (input.state === 'disconnected') return;
      out.push({
        id: input.id,
        name: input.name || 'MIDI Input',
        manufacturer: input.manufacturer || '',
        state: input.state,
      });
    });
    return out;
  }

  public listInputs(): MidiDeviceInfo[] {
    return this.getDevices();
  }

  public selectDevice(deviceId: string | null): void {
    this.selectedDeviceId = deviceId && deviceId.trim() ? deviceId : null;
  }

  public getSelectedDeviceId(): string | null {
    return this.selectedDeviceId;
  }

  public onDevicesChange(listener: (devices: MidiDeviceInfo[]) => void): () => void {
    this.deviceListeners.add(listener);
    return () => {
      this.deviceListeners.delete(listener);
    };
  }

  public setTargetTrack(trackId: string): void {
    if (!trackId) return;
    if (this.lastActiveTrackId && this.lastActiveTrackId !== trackId) {
      this.flushActiveNotes(this.lastActiveTrackId);
    }
    this.targetTrackId = trackId;
    this.lastActiveTrackId = trackId;
  }

  public getTargetTrack(): string {
    return this.storeBridge?.getSelectedTrackId?.() || this.targetTrackId || 'master';
  }

  /**
   * Immediately sends `noteOff` via `dspHost.pushNote` (single unified path into Rust
   * and mounted WCLAP instrument slots) for all currently held and CC64-sustained notes
   * on `trackId` so switching tracks never leaves stuck notes.
   */
  public flushActiveNotes(trackId?: string): void {
    const target = trackId || this.lastActiveTrackId || this.getTargetTrack();
    const stockKind = this.resolveStockKind(target);
    for (let ch = 0; ch < 16; ch++) {
      const notes = new Set<number>([
        ...this.activeChannelNotes[ch],
        ...this.sustainedChannelNotes[ch],
      ]);
      for (const pitch of notes) {
        dspHost.pushNote(target, {
          pitch,
          velocity: 0,
          isOn: 0,
          channel: ch,
          ...(stockKind ? { kind: stockKind } : {}),
        });
      }
      this.activeChannelNotes[ch].clear();
      this.sustainedChannelNotes[ch].clear();
      this.sustainPedal[ch] = 0;
    }
  }

  public clearRetrospectiveMidi(): void {
    this.retroRing = [];
  }

  /**
   * Captures played MIDI notes from the last `seconds` (default 60s) of live input
   * into normalized `PianoRollNote[]` steps relative to the first onset.
   */
  public captureRetrospectiveMidi(bpm = 120, seconds = 60): PianoRollNote[] {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const cutoff = now - Math.max(1, Math.min(60, seconds)) * 1000;
    const recent = this.retroRing.filter((e) => e.tsMs >= cutoff);
    if (recent.length === 0) return [];

    const firstTs = recent[0].tsMs;
    const stepsPerSec = (Math.max(20, Math.min(360, bpm || 120)) / 60) * 4;
    const open = new Map<
      string,
      { tsMs: number; pitch: number; velocity: number; pitchBend: number; slide: number; pressure: number }
    >();
    const notes: PianoRollNote[] = [];
    let seq = 0;

    for (const ev of recent) {
      const k = `${ev.channel}:${ev.pitch}`;
      if (ev.kind === 'on') {
        open.set(k, {
          tsMs: ev.tsMs,
          pitch: ev.pitch,
          velocity: ev.velocity,
          pitchBend: ev.pitchBend,
          slide: ev.slide,
          pressure: ev.pressure,
        });
      } else {
        const started = open.get(k);
        if (!started) continue;
        open.delete(k);
        const startSec = Math.max(0, (started.tsMs - firstTs) / 1000);
        const durSec = Math.max(0.05, (ev.tsMs - started.tsMs) / 1000);
        notes.push({
          id: `retro-midi-${++seq}-${started.pitch}`,
          pitch: midiToPitchName(started.pitch),
          midi: started.pitch,
          startTime: Number((startSec * stepsPerSec).toFixed(3)),
          duration: Number(Math.max(0.25, durSec * stepsPerSec).toFixed(3)),
          velocity: Number(started.velocity.toFixed(3)),
          ...(started.pitchBend !== 0 ? { pitchBend: started.pitchBend } : {}),
          ...(started.slide !== 0.5 ? { slide: started.slide } : {}),
          ...(started.pressure > 0 ? { pressure: started.pressure } : {}),
        });
      }
    }
    // Close any still-held notes at capture time
    for (const started of open.values()) {
      const startSec = Math.max(0, (started.tsMs - firstTs) / 1000);
      const durSec = Math.max(0.1, (now - started.tsMs) / 1000);
      notes.push({
        id: `retro-midi-${++seq}-${started.pitch}`,
        pitch: midiToPitchName(started.pitch),
        midi: started.pitch,
        startTime: Number((startSec * stepsPerSec).toFixed(3)),
        duration: Number(Math.max(0.25, durSec * stepsPerSec).toFixed(3)),
        velocity: Number(started.velocity.toFixed(3)),
      });
    }
    notes.sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
    return notes;
  }

  public setMpeEnabled(enabled: boolean, pitchBendRange?: number): void {
    this.mpeEnabled = Boolean(enabled);
    if (pitchBendRange !== undefined && Number.isFinite(pitchBendRange)) {
      this.pitchBendRange = Math.max(1, Math.min(48, pitchBendRange));
    } else {
      this.pitchBendRange = this.mpeEnabled ? 48 : 2;
    }
  }

  public startLearn(target: MidiLearnTarget, opts?: MidiLearnOptions): void {
    this.ensureDefaultStoreBridge();
    this.learnState = {
      target: { ...target },
      min: opts?.min ?? 0,
      max: opts?.max ?? 1,
      deviceKind: opts?.deviceKind,
      onMapped: opts?.onMapped,
    };
    this.storeBridge?.setLearnTarget?.(this.learnState.target);
  }

  public cancelLearn(): void {
    this.learnState = null;
    this.storeBridge?.setLearnTarget?.(null);
  }

  public getLearnTarget(): MidiLearnTarget | null {
    return this.learnState ? { ...this.learnState.target } : null;
  }

  public setMappings(mappings: MidiMapping[]): void {
    this.mappings = mappings.map((m) => ({ ...m }));
    this.recompileMappings();
  }

  public getMappings(): MidiMapping[] {
    return this.mappings.map((m) => ({ ...m }));
  }

  public onMappedParam(
    listener: (mapping: MidiMapping, value: number, normalized: number) => void,
  ): () => void {
    this.mappedParamListeners.add(listener);
    return () => {
      this.mappedParamListeners.delete(listener);
    };
  }

  public onEvent(
    listener: (packet: UmpPacket) => void,
    options?: { handlesDrums?: boolean },
  ): () => void {
    this.listeners.add(listener);
    if (options?.handlesDrums) {
      this.drumAudioListeners.add(listener);
    }
    return () => {
      this.listeners.delete(listener);
      this.drumAudioListeners.delete(listener);
    };
  }

  public ingestMidi1Bytes(data: Uint8Array, deviceId?: string, timestamp = 0): UmpPacket | null {
    if (this.selectedDeviceId && deviceId && deviceId !== this.selectedDeviceId) {
      return null;
    }
    const packet = midi1BytesToUmp(data, timestamp);
    if (!packet) return null;
    this.routePacketToEngine(packet);
    this.emit(packet);
    return packet;
  }

  private resolveStockKind(trackId: string): 'synth' | 'drums' | 'sampler' | undefined {
    const kind = this.storeBridge?.getTrackInstrumentKind?.(trackId);
    if (kind === 'synth' || kind === 'drums' || kind === 'sampler') return kind;
    return undefined;
  }

  private routePacketToEngine(packet: UmpPacket): void {
    const ch = packet.channel & 0x0f;
    const trackId = this.getTargetTrack();
    if (this.lastActiveTrackId && this.lastActiveTrackId !== trackId) {
      this.flushActiveNotes(this.lastActiveTrackId);
    }
    this.lastActiveTrackId = trackId;
    const stockKind = this.resolveStockKind(trackId);
    const nowTs = typeof performance !== 'undefined' ? performance.now() : Date.now();

    if (packet.kind === 'note_on' && packet.note !== undefined) {
      const pitch = packet.note & 0x7f;
      const vel = Math.max(0.01, Math.min(1, packet.velocity ?? 0.85));
      this.activeChannelNotes[ch].add(pitch);
      this.sustainedChannelNotes[ch].delete(pitch);
      this.retroRing.push({
        tsMs: nowTs,
        kind: 'on',
        channel: ch,
        pitch,
        velocity: vel,
        pitchBend: this.channelPitchBend[ch],
        slide: this.channelSlide[ch],
        pressure: this.channelPressure[ch],
      });
      if (this.retroRing.length > 4096) {
        this.retroRing.splice(0, this.retroRing.length - 4096);
      }
      if (stockKind === 'drums') {
        if (this.drumAudioListeners.size > 0) {
          return;
        }
        const voiceIdx = midiNoteToDrumVoice(pitch);
        const voiceMix = this.storeBridge?.getDrumVoiceMix?.(trackId, voiceIdx);
        if (voiceMix?.muted) return;
        const voiceVol =
          voiceMix && Number.isFinite(voiceMix.volume)
            ? Math.max(0, Math.min(1.5, voiceMix.volume))
            : 1;
        if (voiceVol <= 0.001) return;
        const scaledVel = Math.max(0.05, Math.min(1, vel * voiceVol));
        dspHost.pushNote(trackId, {
          pitch,
          velocity: scaledVel,
          isOn: 1,
          channel: ch,
          pitchBend: this.channelPitchBend[ch],
          slide: this.channelSlide[ch],
          pressure: this.channelPressure[ch],
          kind: 'drums',
        });
        return;
      }
      dspHost.pushNote(trackId, {
        pitch,
        velocity: vel,
        isOn: 1,
        channel: ch,
        pitchBend: this.channelPitchBend[ch],
        slide: this.channelSlide[ch],
        pressure: this.channelPressure[ch],
        ...(stockKind ? { kind: stockKind } : {}),
      });
      if (this.mpeEnabled && (this.channelSlide[ch] !== 0.5 || this.channelPressure[ch] > 0)) {
        dspHost.pushNote(trackId, {
          pitch,
          velocity: vel,
          isOn: 2,
          channel: ch,
          pitchBend: this.channelPitchBend[ch],
          slide: this.channelSlide[ch],
          pressure: this.channelPressure[ch],
          ...(stockKind ? { kind: stockKind } : {}),
        });
      }
      return;
    }

    if (packet.kind === 'note_off' && packet.note !== undefined) {
      const pitch = packet.note & 0x7f;
      this.activeChannelNotes[ch].delete(pitch);
      this.retroRing.push({
        tsMs: nowTs,
        kind: 'off',
        channel: ch,
        pitch,
        velocity: 0,
        pitchBend: 0,
        slide: 0.5,
        pressure: 0,
      });
      if (this.sustainPedal[ch] === 1) {
        this.sustainedChannelNotes[ch].add(pitch);
        return;
      }
      if (stockKind === 'drums' && this.drumAudioListeners.size > 0) {
        return;
      }
      dspHost.pushNote(trackId, {
        pitch,
        velocity: 0,
        isOn: 0,
        channel: ch,
        ...(stockKind ? { kind: stockKind } : {}),
      });
      return;
    }

    if (packet.kind === 'pitch_bend' && packet.value !== undefined) {
      const semi = packet.value * this.pitchBendRange;
      this.channelPitchBend[ch] = semi;
      this.pushMpeExpression(trackId, ch, 'pitch');
      return;
    }

    if (packet.kind === 'pressure' && packet.value !== undefined) {
      this.channelPressure[ch] = Math.max(0, Math.min(1, packet.value));
      this.pushMpeExpression(trackId, ch, 'pressure');
      return;
    }

    if (packet.kind === 'poly_pressure' && packet.note !== undefined && packet.value !== undefined) {
      const pitch = packet.note & 0x7f;
      const press = Math.max(0, Math.min(1, packet.value));
      dspHost.pushNote(trackId, {
        pitch,
        isOn: 2,
        channel: ch,
        pitchBend: this.channelPitchBend[ch],
        slide: this.channelSlide[ch],
        pressure: press,
        ...(stockKind ? { kind: stockKind } : {}),
      });
      return;
    }

    if (packet.kind === 'cc' && packet.controller !== undefined && packet.value !== undefined) {
      const cc = packet.controller & 0x7f;
      const norm = Math.max(0, Math.min(1, packet.value));

      // Active MIDI Learn capture strictly skips Sustain Pedal (CC64) so pedaling never hijacks a knob
      if (this.learnState && cc !== 64) {
        const captured: MidiMapping = {
          cc,
          channel: ch,
          trackId: this.learnState.target.trackId,
          deviceId: this.learnState.target.deviceId,
          paramKey: this.learnState.target.paramKey,
          min: this.learnState.min,
          max: this.learnState.max,
        };
        const explicitKind = this.learnState.deviceKind;
        const cb = this.learnState.onMapped;
        this.learnState = null;
        this.mappings = [
          ...this.mappings.filter((m) => !(m.cc === cc && m.channel === ch)),
          captured,
        ];
        this.compiledMappings = [
          ...this.compiledMappings.filter(
            (entry) => !(entry.mapping.cc === cc && entry.mapping.channel === ch),
          ),
          this.compileMapping(captured, explicitKind),
        ];
        this.storeBridge?.upsertMapping?.(captured);
        this.storeBridge?.setLearnTarget?.(null);
        cb?.(captured);
        return;
      }

      // Sustain Pedal (CC64)
      if (cc === 64) {
        const down = norm >= 0.5 ? 1 : 0;
        const wasDown = this.sustainPedal[ch];
        this.sustainPedal[ch] = down;
        if (wasDown === 1 && down === 0) {
          for (const pitch of this.sustainedChannelNotes[ch]) {
            if (!this.activeChannelNotes[ch].has(pitch)) {
              dspHost.pushNote(trackId, {
                pitch,
                velocity: 0,
                isOn: 0,
                channel: ch,
                ...(stockKind ? { kind: stockKind } : {}),
              });
            }
          }
          this.sustainedChannelNotes[ch].clear();
        }
        return;
      }

      // MPE Timbre / Slide (CC74)
      if (cc === 74 && this.mpeEnabled) {
        this.channelSlide[ch] = norm;
        this.pushMpeExpression(trackId, ch, 'slide');
      }

      // Apply learned CC -> Device parameter mappings live (zero string allocation on WCLAP hot path)
      for (let i = 0; i < this.compiledMappings.length; i++) {
        const entry = this.compiledMappings[i];
        const m = entry.mapping;
        if (m.cc === cc && m.channel === ch) {
          const scaled = m.min + norm * (m.max - m.min);
          this.storeBridge?.applyDeviceParam?.(m.trackId, m.deviceId, m.paramKey, scaled);
          if (entry.isWclap && entry.numericParamId >= 0) {
            if (wclapHost.getInstance(m.deviceId)) {
              wclapHost.setParam(m.deviceId, entry.numericParamId, scaled);
            } else {
              dspHost.setExternalParam(m.trackId, m.deviceId, entry.numericParamId, scaled);
            }
          }
          for (const listener of this.mappedParamListeners) {
            try {
              listener(m, scaled, norm);
            } catch (err) {
              console.warn('[midi] mapped param listener error:', err);
            }
          }
        }
      }
    }
  }

  private pushMpeExpression(
    trackId: string,
    ch: number,
    _changed: 'pitch' | 'slide' | 'pressure',
  ): void {
    const active = this.activeChannelNotes[ch];
    const sustained = this.sustainedChannelNotes[ch];
    const stockKind = this.resolveStockKind(trackId);
    const pitchBend = this.channelPitchBend[ch];
    const slide = this.channelSlide[ch];
    const pressure = this.channelPressure[ch];

    let dispatched = 0;
    for (const pitch of active) {
      dspHost.pushNote(trackId, {
        pitch,
        isOn: 2,
        channel: ch,
        pitchBend,
        slide,
        pressure,
        ...(stockKind ? { kind: stockKind } : {}),
      });
      dispatched += 1;
    }
    for (const pitch of sustained) {
      if (active.has(pitch)) continue;
      dspHost.pushNote(trackId, {
        pitch,
        isOn: 2,
        channel: ch,
        pitchBend,
        slide,
        pressure,
        ...(stockKind ? { kind: stockKind } : {}),
      });
      dispatched += 1;
    }

    if (dispatched === 0) {
      dspHost.pushNote(trackId, {
        pitch: 60,
        isOn: 2,
        channel: ch,
        pitchBend,
        slide,
        pressure,
        ...(stockKind ? { kind: stockKind } : {}),
      });
    }
  }

  public emit(packet: UmpPacket): void {
    for (const listener of this.listeners) {
      try {
        listener(packet);
      } catch (err) {
        console.warn('[midi] packet listener error:', err);
      }
    }
  }

  public dispose(): void {
    if (this.access) {
      this.access.inputs.forEach((input) => {
        input.onmidimessage = null;
      });
      this.access.onstatechange = null;
      this.access = null;
    }
    this.activeInputs.clear();
    this.listeners.clear();
    this.drumAudioListeners.clear();
    this.deviceListeners.clear();
    this.mappedParamListeners.clear();
    this.learnState = null;
    this.flushActiveNotes();
    this.retroRing = [];
    this.lastActiveTrackId = null;
  }
}

export const midiHost = new MidiHost();
