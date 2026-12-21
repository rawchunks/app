// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dspHost } from '@/lib/daw/host';
import {
  MidiHost,
  exportMidiFile,
  midiNoteToDrumVoice,
  parseMidiFile,
} from '@/lib/daw/midi';
import type { MidiMapping } from '@/lib/daw/types';

describe('Web MIDI 1.0 / MPE / CC64 / Learn & Standard MIDI File (.mid)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips SMF0 .mid export -> parse preserving BPM, pitches, step times, durations & velocities', () => {
    const srcNotes = [
      { midi: 60, startTime: 0, duration: 4, velocity: 0.9 },
      { midi: 64, startTime: 4, duration: 2, velocity: 0.75 },
      { midi: 67, startTime: 6, duration: 6, velocity: 0.65 },
      { midi: 72, startTime: 12, duration: 4, velocity: 0.95 },
    ];
    const smf = exportMidiFile(srcNotes, 128, 480);
    expect(smf.byteLength).toBeGreaterThan(30);
    // Verify MThd header magic
    expect(String.fromCharCode(smf[0], smf[1], smf[2], smf[3])).toBe('MThd');

    const parsed = parseMidiFile(smf);
    expect(parsed.format).toBe(0);
    expect(parsed.ticksPerQuarter).toBe(480);
    expect(parsed.bpm).toBeCloseTo(128, 1);
    expect(parsed.notes.length).toBe(srcNotes.length);

    for (let i = 0; i < srcNotes.length; i++) {
      expect(parsed.notes[i].midi).toBe(srcNotes[i].midi);
      expect(parsed.notes[i].startTime).toBeCloseTo(srcNotes[i].startTime, 3);
      expect(parsed.notes[i].duration).toBeCloseTo(srcNotes[i].duration, 3);
      expect(parsed.notes[i].velocity).toBeCloseTo(srcNotes[i].velocity, 1);
    }
  });

  it('parses SMF1 multi-track MIDI files with running status and velocity-0 noteOff', () => {
    // Construct a minimal SMF1 file with 2 tracks: tempo track + note track using running status
    const header = [
      0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06,
      0x00, 0x01, // format 1
      0x00, 0x02, // 2 tracks
      0x01, 0xe0, // 480 tpq (120 ticks per 16th)
    ];
    // Track 0: tempo 100 BPM = 600000 us = 0x0927C0
    const t0Data = [0x00, 0xff, 0x51, 0x03, 0x09, 0x27, 0xc0, 0x00, 0xff, 0x2f, 0x00];
    const t0 = [0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, t0Data.length, ...t0Data];
    // Track 1: NoteOn C4 (60) vel 100 at tick 0; running status NoteOn C4 vel 0 (NoteOff) at tick 240 (VLQ: 0x81 0x70)
    const t1Data = [0x00, 0x90, 60, 100, 0x81, 0x70, 60, 0, 0x00, 0xff, 0x2f, 0x00];
    const t1 = [0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, t1Data.length, ...t1Data];

    const parsed = parseMidiFile(new Uint8Array([...header, ...t0, ...t1]));
    expect(parsed.format).toBe(1);
    expect(parsed.bpm).toBeCloseTo(100, 1);
    expect(parsed.notes.length).toBe(1);
    expect(parsed.notes[0].midi).toBe(60);
    expect(parsed.notes[0].pitch).toBe('C4');
    expect(parsed.notes[0].startTime).toBeCloseTo(0, 3);
    expect(parsed.notes[0].duration).toBeCloseTo(2, 3); // 240 / 120 = 2 sixteenth steps
  });

  it('routes MPE pitch-bend/slide/pressure, CC64 sustain pedal, and MIDI Learn live to dspHost & store bridge', () => {
    const host = new MidiHost();
    const pushSpy = vi.spyOn(dspHost, 'pushNote');
    const appliedParams: Array<{ trackId: string; deviceId: string; paramKey: string; value: number }> = [];
    const savedMappings: MidiMapping[] = [];

    host.connectStore({
      getSelectedTrackId: () => 'keys-1',
      upsertMapping: (m) => savedMappings.push(m),
      applyDeviceParam: (trackId, deviceId, paramKey, value) => {
        appliedParams.push({ trackId, deviceId, paramKey, value });
      },
    });
    host.setMpeEnabled(true, 48);

    // 1. Engage sustain pedal CC64 on channel 2, play NoteOn 64, release NoteOff 64 (must be held!)
    host.ingestMidi1Bytes(new Uint8Array([0xb2, 64, 127]));
    host.ingestMidi1Bytes(new Uint8Array([0x92, 64, 100]));
    host.ingestMidi1Bytes(new Uint8Array([0x82, 64, 0]));

    expect(pushSpy).toHaveBeenCalledTimes(1); // Only NoteOn sent, NoteOff deferred by CC64!
    expect(pushSpy.mock.calls[0][0]).toBe('keys-1');
    expect(pushSpy.mock.calls[0][1].isOn).toBe(1);

    // 2. MPE per-channel pitch-bend (+half range = +24 semitones) + CC74 slide + pressure
    host.ingestMidi1Bytes(new Uint8Array([0xe2, 0x00, 0x60])); // 12288 -> +0.5 -> +24 semi
    host.ingestMidi1Bytes(new Uint8Array([0xb2, 74, 127]));    // slide = 1.0
    host.ingestMidi1Bytes(new Uint8Array([0xd2, 64]));         // pressure ~0.5

    const mpeCall = pushSpy.mock.calls[pushSpy.mock.calls.length - 1][1];
    expect(mpeCall.isOn).toBe(2);
    expect(mpeCall.channel).toBe(2);
    expect(mpeCall.pitchBend).toBeCloseTo(24, 0);
    expect(mpeCall.slide).toBeCloseTo(1, 2);
    expect(mpeCall.pressure).toBeGreaterThan(0.45);

    // 3. Release sustain pedal CC64 -> held NoteOff 64 MUST flush now
    host.ingestMidi1Bytes(new Uint8Array([0xb2, 64, 0]));
    const releaseCall = pushSpy.mock.calls[pushSpy.mock.calls.length - 1][1];
    expect(releaseCall.isOn).toBe(0);
    expect(releaseCall.pitch).toBe(64);

    // 4. MIDI Learn -> bind CC19 ch0 to cutoff [200..8000] and drive live param
    const learned: MidiMapping[] = [];
    host.startLearn(
      { trackId: 'keys-1', deviceId: 'flt-1', paramKey: 'cutoff' },
      { min: 200, max: 8000, onMapped: (m) => learned.push(m) },
    );
    expect(host.getLearnTarget()?.paramKey).toBe('cutoff');

    host.ingestMidi1Bytes(new Uint8Array([0xb0, 19, 64])); // Captured by Learn
    expect(host.getLearnTarget()).toBeNull();
    expect(learned.length).toBe(1);
    expect(savedMappings.length).toBe(1);
    expect(learned[0].cc).toBe(19);

    // Drive mapped CC19 to 127 -> cutoff should hit 8000
    host.ingestMidi1Bytes(new Uint8Array([0xb0, 19, 127]));
    expect(appliedParams.length).toBe(1);
    expect(appliedParams[0]).toEqual({
      trackId: 'keys-1',
      deviceId: 'flt-1',
      paramKey: 'cutoff',
      value: 8000,
    });

    host.dispose();
  });

  it('maps primary and secondary GM drum notes identically to Rust Drums::midi_to_voice and prevents drum double-triggering', () => {
    // Primary + secondary GM drum mappings matching packages/dsp/crates/core/src/devices/drums.rs
    expect(midiNoteToDrumVoice(35)).toBe(15); // Acoustic Bass / Sub
    expect(midiNoteToDrumVoice(36)).toBe(0);  // Kick
    expect(midiNoteToDrumVoice(37)).toBe(5);  // Rim
    expect(midiNoteToDrumVoice(38)).toBe(1);  // Acoustic Snare
    expect(midiNoteToDrumVoice(40)).toBe(1);  // Electric Snare (secondary!)
    expect(midiNoteToDrumVoice(39)).toBe(4);  // Clap
    expect(midiNoteToDrumVoice(41)).toBe(6);  // Low Floor Tom
    expect(midiNoteToDrumVoice(43)).toBe(6);  // High Floor Tom (secondary!)
    expect(midiNoteToDrumVoice(42)).toBe(2);  // Closed Hi-Hat
    expect(midiNoteToDrumVoice(44)).toBe(2);  // Pedal Hi-Hat (secondary!)
    expect(midiNoteToDrumVoice(45)).toBe(7);  // Low Tom / Mid Tom
    expect(midiNoteToDrumVoice(47)).toBe(7);  // Low-Mid Tom (secondary!)
    expect(midiNoteToDrumVoice(46)).toBe(3);  // Open Hi-Hat
    expect(midiNoteToDrumVoice(48)).toBe(8);  // Hi-Mid Tom
    expect(midiNoteToDrumVoice(50)).toBe(8);  // High Tom (secondary!)
    expect(midiNoteToDrumVoice(49)).toBe(10); // Crash
    expect(midiNoteToDrumVoice(57)).toBe(10); // Crash 2
    expect(midiNoteToDrumVoice(51)).toBe(9);  // Ride
    expect(midiNoteToDrumVoice(56)).toBe(11); // Cowbell
    expect(midiNoteToDrumVoice(62)).toBe(14); // Perc 1
    expect(midiNoteToDrumVoice(63)).toBe(15); // Perc 2
    expect(midiNoteToDrumVoice(70)).toBe(13); // Shaker
    expect(midiNoteToDrumVoice(75)).toBe(12); // Clave

    const host = new MidiHost();
    const pushSpy = vi.spyOn(dspHost, 'pushNote');
    let voiceMuted = false;
    let voiceVolume = 0.5;
    host.connectStore({
      getSelectedTrackId: () => 'drums-1',
      getTrackInstrumentKind: () => 'drums',
      getDrumVoiceMix: (_tid, vIdx) => (vIdx === 1 ? { muted: voiceMuted, volume: voiceVolume } : { muted: false, volume: 1 }),
    });

    // 1. Drums UI closed -> routePacketToEngine triggers ONCE with voice volume scaling
    host.ingestMidi1Bytes(new Uint8Array([0x99, 40, 100])); // Secondary snare -> voice 1, vol 0.5
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy.mock.calls[0][1].kind).toBe('drums');
    expect(pushSpy.mock.calls[0][1].velocity).toBeCloseTo((100 / 127) * 0.5, 2);

    // 2. Muted drum voice -> skipped cleanly (0 triggers)
    voiceMuted = true;
    host.ingestMidi1Bytes(new Uint8Array([0x99, 40, 100]));
    expect(pushSpy).toHaveBeenCalledTimes(1);

    // 3. Drums UI open (handlesDrums: true) -> engine route deferred to UI so zero double-trigger!
    voiceMuted = false;
    const received: number[] = [];
    const unsub = host.onEvent(
      (pkt) => {
        if (pkt.kind === 'note_on' && pkt.note !== undefined) received.push(pkt.note);
      },
      { handlesDrums: true },
    );
    host.ingestMidi1Bytes(new Uint8Array([0x99, 36, 110]));
    expect(pushSpy).toHaveBeenCalledTimes(1); // NOT pushed to dspHost a second time!
    expect(received).toEqual([36]);

    unsub();
    host.dispose();
  });
});
