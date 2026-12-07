/**
 * WebMIDI 1.0 -> 64-bit Internal MIDI 2.0 UMP & MPE Normalizer
 */

export type UmpKind = 'note_on' | 'note_off' | 'cc' | 'pitch_bend' | 'pressure' | 'poly_pressure' | 'unknown';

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

export class MidiHost {
  private access: MIDIAccess | null = null;
  private listeners = new Set<(packet: UmpPacket) => void>();
  private activeInputIds = new Set<string>();

  public async init(): Promise<boolean> {
    if (this.access) return true;
    if (typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') {
      return false;
    }
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      this.bindAllInputs();
      this.access.onstatechange = () => this.bindAllInputs();
      return true;
    } catch {
      return false;
    }
  }

  private bindAllInputs(): void {
    if (!this.access) return;
    this.access.inputs.forEach((input) => {
      if (this.activeInputIds.has(input.id)) return;
      this.activeInputIds.add(input.id);
      input.onmidimessage = (ev: MIDIMessageEvent) => {
        if (!ev.data) return;
        const packet = midi1BytesToUmp(ev.data, ev.timeStamp);
        if (packet) this.emit(packet);
      };
    });
  }

  public listInputs(): MidiDeviceInfo[] {
    if (!this.access) return [];
    const out: MidiDeviceInfo[] = [];
    this.access.inputs.forEach((input) => {
      out.push({
        id: input.id,
        name: input.name || 'MIDI Input',
        manufacturer: input.manufacturer || '',
        state: input.state,
      });
    });
    return out;
  }

  public onEvent(listener: (packet: UmpPacket) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public emit(packet: UmpPacket): void {
    for (const listener of this.listeners) {
      try {
        listener(packet);
      } catch {}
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
    this.activeInputIds.clear();
    this.listeners.clear();
  }
}

export const midiHost = new MidiHost();
