pub mod automation;
pub mod bounce;
pub mod clip;
pub mod devices;
pub mod engine;
pub mod math;
pub mod meter;
pub mod pdc;
pub mod transport;

use crate::automation::Target;
use crate::devices::{Device, DeviceKind};
use crate::engine::{Engine, TRANSFER_LEN};
use crate::meter::TELEMETRY_LEN;
use core::cell::UnsafeCell;

/// Single-threaded AudioWorklet / WASM global engine holder (zero host imports, zero mutexes).
struct GlobalEngine(UnsafeCell<Option<Engine>>);
unsafe impl Sync for GlobalEngine {}

static ENGINE: GlobalEngine = GlobalEngine(UnsafeCell::new(None));

#[inline(always)]
fn with_engine<R, F: FnOnce(&mut Engine) -> R>(f: F) -> R {
    // SAFETY: WASM32 AudioWorklet executes strictly single-threaded per instance.
    let slot = unsafe { &mut *ENGINE.0.get() };
    let eng = slot.get_or_insert_with(|| Engine::new(48000.0));
    f(eng)
}

// ============================================================================
// WASM C-ABI EXPORTS (ZERO HOST IMPORTS, PANIC-FREE, ZERO-ALLOC IN process())
// ============================================================================

#[no_mangle]
pub extern "C" fn engine_init(sample_rate: f64) -> u32 {
    let slot = unsafe { &mut *ENGINE.0.get() };
    *slot = Some(Engine::new(sample_rate));
    1
}

#[no_mangle]
pub extern "C" fn engine_reset() {
    with_engine(|e| e.reset());
}

#[no_mangle]
pub extern "C" fn engine_process(frames: u32) {
    with_engine(|e| e.process(frames as usize));
}

#[no_mangle]
pub extern "C" fn get_in_left_ptr() -> *mut f32 {
    with_engine(|e| e.io_in_l.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn get_in_right_ptr() -> *mut f32 {
    with_engine(|e| e.io_in_r.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn get_out_left_ptr() -> *const f32 {
    with_engine(|e| e.io_out_l.as_ptr())
}

#[no_mangle]
pub extern "C" fn get_out_right_ptr() -> *const f32 {
    with_engine(|e| e.io_out_r.as_ptr())
}

#[no_mangle]
pub extern "C" fn get_ext_in_left_ptr() -> *mut f32 {
    with_engine(|e| e.ext_in_l.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn get_ext_in_right_ptr() -> *mut f32 {
    with_engine(|e| e.ext_in_r.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn get_ext_out_left_ptr() -> *mut f32 {
    with_engine(|e| e.ext_out_l.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn get_ext_out_right_ptr() -> *mut f32 {
    with_engine(|e| e.ext_out_r.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn get_transfer_ptr() -> *mut f32 {
    with_engine(|e| e.transfer_buf.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn get_transfer_len() -> u32 {
    TRANSFER_LEN as u32
}

#[no_mangle]
pub extern "C" fn get_telemetry_ptr() -> *const f32 {
    with_engine(|e| e.meter.telemetry.as_ptr())
}

#[no_mangle]
pub extern "C" fn get_telemetry_len() -> u32 {
    TELEMETRY_LEN as u32
}

#[no_mangle]
pub extern "C" fn get_total_pdc() -> u32 {
    with_engine(|e| e.pdc.total_pdc as u32)
}

#[no_mangle]
pub extern "C" fn get_clip_memory_bytes() -> u32 {
    with_engine(|e| e.clips.byte_len() as u32)
}

#[no_mangle]
pub extern "C" fn get_track_count() -> u32 {
    with_engine(|e| e.tracks.len() as u32)
}

// --- Transport ---

#[no_mangle]
pub extern "C" fn transport_play() {
    with_engine(|e| e.transport.playing = true);
}

#[no_mangle]
pub extern "C" fn transport_pause() {
    with_engine(|e| e.transport.playing = false);
}

#[no_mangle]
pub extern "C" fn transport_stop() {
    with_engine(|e| {
        e.transport.playing = false;
        e.transport.playhead_samples = 0;
        for t in &mut e.tracks {
            for s in &mut t.slots {
                match &mut s.device {
                    Device::Synth(syn) => syn.all_notes_off(),
                    Device::Drums(drm) => drm.all_off(),
                    _ => {}
                }
            }
        }
    });
}

#[no_mangle]
pub extern "C" fn transport_seek(sec: f64) {
    with_engine(|e| e.transport.seek_sec(sec));
}

#[no_mangle]
pub extern "C" fn transport_set_bpm(bpm: f64) {
    with_engine(|e| e.transport.set_bpm(bpm));
}

#[no_mangle]
pub extern "C" fn transport_set_time_sig(num: u32, den: u32) {
    with_engine(|e| e.transport.set_time_sig(num, den));
}

#[no_mangle]
pub extern "C" fn transport_set_loop(enabled: u32, start_sec: f64, end_sec: f64) {
    with_engine(|e| e.transport.set_loop(enabled != 0, start_sec, end_sec));
}

#[no_mangle]
pub extern "C" fn transport_get_playhead() -> f64 {
    with_engine(|e| e.transport.playhead_sec())
}

// --- Compact f32 Clip Pool (Zero-Fragmentation Chunked Transfer) ---

#[no_mangle]
pub extern "C" fn clip_begin(clip_id: u32, channels: u32, frames: u32, sample_rate: f64) {
    with_engine(|e| e.clips.begin(clip_id, channels, frames as usize, sample_rate));
}

#[no_mangle]
pub extern "C" fn clip_write_chunk(clip_id: u32, channel: u32, dst_offset: u32, count: u32) -> u32 {
    with_engine(|e| {
        let n = (count as usize).min(e.transfer_buf.len());
        let ok = e
            .clips
            .write_chunk(clip_id, channel, dst_offset as usize, &e.transfer_buf[..n]);
        if ok { 1 } else { 0 }
    })
}

#[no_mangle]
pub extern "C" fn clip_remove(clip_id: u32) {
    with_engine(|e| e.clips.remove(clip_id));
}

// --- Tracks, Channel Strip & Aux Routing ---

#[no_mangle]
pub extern "C" fn track_create(track_id: u32) -> u32 {
    with_engine(|e| if e.create_track(track_id) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn track_remove(track_id: u32) -> u32 {
    with_engine(|e| if e.remove_track(track_id) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn aux_assign(aux_a_track_id: i32, aux_b_track_id: i32) {
    with_engine(|e| e.assign_aux(aux_a_track_id, aux_b_track_id));
}

#[no_mangle]
pub extern "C" fn track_set_mixer(
    track_id: u32,
    volume: f64,
    pan: f64,
    trim_db: f64,
    hpf_hz: f64,
    width: f64,
    polarity: u32,
    mono: u32,
    mute: u32,
    solo: u32,
    dim: u32,
    send_a: f64,
    send_b: f64,
    out_bus: u32,
    sidechain_src: i32,
) -> u32 {
    with_engine(|e| {
        if e.set_track_mixer(
            track_id,
            volume,
            pan,
            trim_db,
            hpf_hz,
            width,
            polarity != 0,
            mono != 0,
            mute != 0,
            solo != 0,
            dim != 0,
            send_a,
            send_b,
            out_bus,
            sidechain_src,
        ) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn track_set_strip_field(track_id: u32, field: u32, value: f64) -> u32 {
    with_engine(|e| if e.set_track_strip_field(track_id, field, value) { 1 } else { 0 })
}

// --- Placements & WaveSculpt Anchors ---

#[no_mangle]
pub extern "C" fn track_clear_placements(track_id: u32) -> u32 {
    with_engine(|e| if e.clear_placements(track_id) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn track_add_placement(
    track_id: u32,
    clip_id: u32,
    start_sec: f64,
    offset_sec: f64,
    duration_sec: f64,
    fade_in_sec: f64,
    fade_out_sec: f64,
    gain: f32,
) -> i32 {
    with_engine(|e| {
        e.add_placement(
            track_id,
            clip_id,
            start_sec,
            offset_sec,
            duration_sec,
            fade_in_sec,
            fade_out_sec,
            gain,
        )
    })
}

#[no_mangle]
pub extern "C" fn placement_add_anchor(
    track_id: u32,
    placement_idx: u32,
    position: f64,
    radius: f64,
    gain_db: f64,
    time_shift: f64,
    bend: f64,
    smash: f64,
    smooth: f64,
    sharpen: f64,
) -> u32 {
    with_engine(|e| {
        if e.add_placement_anchor(
            track_id,
            placement_idx as usize,
            position,
            radius,
            gain_db,
            time_shift,
            bend,
            smash,
            smooth,
            sharpen,
        ) {
            1
        } else {
            0
        }
    })
}

// --- Devices ---

#[no_mangle]
pub extern "C" fn device_add(track_id: u32, slot_id: u32, kind: u32, index: i32) -> u32 {
    with_engine(|e| {
        if e.add_device(track_id, slot_id, DeviceKind::from_u32(kind), index) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn device_remove(track_id: u32, slot_id: u32) -> u32 {
    with_engine(|e| if e.remove_device(track_id, slot_id) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn device_move(track_id: u32, slot_id: u32, to_index: u32) -> u32 {
    with_engine(|e| if e.move_device(track_id, slot_id, to_index as usize) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn device_set_bypass(track_id: u32, slot_id: u32, bypassed: u32) -> u32 {
    with_engine(|e| if e.set_device_bypass(track_id, slot_id, bypassed != 0) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn device_set_param(track_id: u32, slot_id: u32, param_id: u32, value: f64) -> u32 {
    with_engine(|e| if e.set_device_param(track_id, slot_id, param_id, value) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn device_get_param(track_id: u32, slot_id: u32, param_id: u32) -> f64 {
    with_engine(|e| e.get_device_param(track_id, slot_id, param_id))
}

#[no_mangle]
pub extern "C" fn eq_magnitude_db(track_id: u32, slot_id: u32, freq_hz: f64) -> f64 {
    with_engine(|e| e.eq_magnitude_db(track_id, slot_id, freq_hz))
}

#[no_mangle]
pub extern "C" fn lufs_match(target_lufs: f64) -> f64 {
    with_engine(|e| e.match_lufs(target_lufs))
}

// --- Automation Lanes ---

#[no_mangle]
pub extern "C" fn automation_clear(track_id: u32, target_filter: i32, slot_id: u32, param_id: u32) -> u32 {
    with_engine(|e| {
        if e.clear_automation(track_id, target_filter, slot_id, param_id) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn automation_add_point(
    track_id: u32,
    target: u32,
    slot_id: u32,
    param_id: u32,
    time_sec: f64,
    value: f64,
    curve: f64,
) -> u32 {
    with_engine(|e| {
        if e.add_automation_point(
            track_id,
            Target::from_u32(target),
            slot_id,
            param_id,
            time_sec,
            value,
            curve,
        ) {
            1
        } else {
            0
        }
    })
}

// --- Instruments: Synth, Drums, Sampler ---

#[no_mangle]
pub extern "C" fn synth_note_on(
    track_id: u32,
    midi: u32,
    velocity: f64,
    duration_sec: f64,
    wave: i32,
    lpf_hz: f64,
    hpf_hz: f64,
    pan: f64,
    gain: f64,
) -> u32 {
    with_engine(|e| {
        if e.synth_note_on(
            track_id,
            midi.min(127) as u8,
            velocity,
            duration_sec,
            wave,
            lpf_hz,
            hpf_hz,
            pan,
            gain,
        ) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn synth_note_off(track_id: u32, midi: u32) -> u32 {
    with_engine(|e| if e.synth_note_off(track_id, midi.min(127) as u8) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn track_clear_notes(track_id: u32) -> u32 {
    with_engine(|e| if e.clear_scheduled_notes(track_id) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn track_add_note(
    track_id: u32,
    start_sec: f64,
    duration_sec: f64,
    midi: u32,
    velocity: f64,
    wave: i32,
    lpf_hz: f64,
    hpf_hz: f64,
    pan: f64,
    gain: f64,
) -> u32 {
    with_engine(|e| {
        if e.add_scheduled_note(
            track_id,
            start_sec,
            duration_sec,
            midi.min(127) as u8,
            velocity,
            wave,
            lpf_hz,
            hpf_hz,
            pan,
            gain,
        ) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn drum_trigger(
    track_id: u32,
    voice: u32,
    velocity: f64,
    pan: f64,
    tune_semi: f64,
    decay_scale: f64,
) -> u32 {
    with_engine(|e| {
        if e.drum_trigger(track_id, voice, velocity, pan, tune_semi, decay_scale) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn track_clear_drums(track_id: u32) -> u32 {
    with_engine(|e| if e.clear_scheduled_drums(track_id) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn track_add_drum(
    track_id: u32,
    start_sec: f64,
    voice: u32,
    velocity: f64,
    pan: f64,
    tune_semi: f64,
    decay_scale: f64,
) -> u32 {
    with_engine(|e| {
        if e.add_scheduled_drum(track_id, start_sec, voice, velocity, pan, tune_semi, decay_scale) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn sampler_clear_zones(track_id: u32) -> u32 {
    with_engine(|e| if e.sampler_clear_zones(track_id) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn sampler_add_zone(
    track_id: u32,
    clip_id: u32,
    low_note: u32,
    high_note: u32,
    root_note: u32,
    low_vel: f64,
    high_vel: f64,
    start_sec: f64,
    end_sec: f64,
    loop_mode: u32,
    gain_db: f64,
    pan: f64,
) -> u32 {
    with_engine(|e| {
        if e.sampler_add_zone(
            track_id,
            clip_id,
            low_note.min(127) as u8,
            high_note.min(127) as u8,
            root_note.min(127) as u8,
            low_vel,
            high_vel,
            start_sec,
            end_sec,
            loop_mode != 0,
            gain_db,
            pan,
        ) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn sampler_note_on(track_id: u32, midi: u32, velocity: f64, pan: f64) -> u32 {
    with_engine(|e| if e.sampler_note_on(track_id, midi.min(127) as u8, velocity, pan) { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn sampler_note_off(track_id: u32, midi: u32) -> u32 {
    with_engine(|e| if e.sampler_note_off(track_id, midi.min(127) as u8) { 1 } else { 0 })
}

// --- Offline Headless Bounce (WAV 16/24/32f & Pure-Rust Lossless FLAC) ---

#[no_mangle]
pub extern "C" fn bounce_render(start_sec: f64, duration_sec: f64, format: u32) -> u32 {
    with_engine(|e| e.render_offline(start_sec, duration_sec, format) as u32)
}

#[no_mangle]
pub extern "C" fn bounce_get_ptr() -> *const u8 {
    with_engine(|e| e.bounce_bytes.as_ptr())
}

#[no_mangle]
pub extern "C" fn bounce_get_len() -> u32 {
    with_engine(|e| e.bounce_bytes.len() as u32)
}

#[no_mangle]
pub extern "C" fn bounce_clear() {
    with_engine(|e| e.clear_bounce());
}

#[no_mangle]
pub extern "C" fn flac_encode_begin(frames: u32, sample_rate: u32, bit_depth: u32) {
    with_engine(|e| e.flac_encode_begin(frames as usize, sample_rate, bit_depth as u16));
}

#[no_mangle]
pub extern "C" fn flac_encode_write_chunk(channel: u32, dst_offset: u32, count: u32) -> u32 {
    with_engine(|e| {
        if e.flac_encode_write_chunk(channel, dst_offset as usize, count as usize) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn flac_encode_finish() -> u32 {
    with_engine(|e| e.flac_encode_finish() as u32)
}

// ============================================================================
// COMPREHENSIVE 64-BIT DSP, PDC, LUFS, FFT, AUTOMATION & MEMORY UNIT TESTS
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::{lin_to_db, Rng, TWO_PI};
    use crate::meter::{SPECTRUM_BINS, SPECTRUM_OFFSET, TELEMETRY_LEN};

    fn make_sine(sr: f64, freq: f64, frames: usize, amp: f32) -> Vec<f32> {
        (0..frames)
            .map(|i| ((i as f64 * freq * TWO_PI / sr).sin() as f32) * amp)
            .collect()
    }

    fn rms(buf: &[f32]) -> f64 {
        let sum: f64 = buf.iter().map(|&x| (x as f64) * (x as f64)).sum();
        (sum / buf.len().max(1) as f64).sqrt()
    }

    fn load_stereo_clip(eng: &mut Engine, clip_id: u32, left: &[f32], right: &[f32]) {
        eng.clips.begin(clip_id, 2, left.len(), eng.sample_rate);
        eng.clips.write_chunk(clip_id, 0, 0, left);
        eng.clips.write_chunk(clip_id, 1, 0, right);
    }

    #[test]
    fn exact_pdc_parallel_null_below_minus_120_dbfs() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let frames = 4800;
        let tone = make_sine(sr, 440.0, frames, 0.5);
        load_stereo_clip(&mut eng, 1, &tone, &tone);

        assert!(eng.create_track(1));
        assert!(eng.create_track(2));

        // Track 1: Linear-Phase EQ (flat 0 dB -> exact 115-sample PDC)
        assert!(eng.add_device(1, 10, DeviceKind::Eq, -1));
        assert!(eng.set_device_param(1, 10, 0, 1.0)); // linear_phase = true
        assert_eq!(eng.pdc.total_pdc, 115);

        // Track 2: Dry, polarity inverted (Ø) -> PDC automatically inserts 115-sample alignment delay
        assert!(eng.set_track_strip_field(2, 5, 1.0)); // polarity = true

        eng.add_placement(1, 1, 0.0, 0.0, 0.1, 0.0, 0.0, 1.0);
        eng.add_placement(2, 1, 0.0, 0.0, 0.1, 0.0, 0.0, 1.0);
        eng.transport.playing = true;

        // Skip initial 8ms PDC crossfade settle (~512 samples) + 115 sample FIR warmup
        for _ in 0..8 {
            eng.process(128);
        }

        // Measure residual sum across steady-state blocks: must cancel to < -120 dBFS!
        let mut peak_residual = 0.0_f64;
        for _ in 0..16 {
            eng.process(128);
            for i in 0..128 {
                peak_residual = peak_residual
                    .max((eng.io_out_l[i] as f64).abs())
                    .max((eng.io_out_r[i] as f64).abs());
            }
        }
        let residual_db = lin_to_db(peak_residual);
        assert!(
            peak_residual < 1e-6 && residual_db <= -120.0,
            "Parallel PDC null failed: residual = {:.2} dBFS (peak={:e})",
            residual_db,
            peak_residual
        );

        // Sanity check: flip polarity back to normal -> summed output MUST be loud (~1.0 peak)!
        assert!(eng.set_track_strip_field(2, 5, 0.0));
        eng.transport.seek_sec(0.0);
        for _ in 0..8 {
            eng.process(128);
        }
        let mut peak_sum = 0.0_f64;
        for _ in 0..8 {
            eng.process(128);
            for i in 0..128 {
                peak_sum = peak_sum.max((eng.io_out_l[i] as f64).abs());
            }
        }
        assert!(peak_sum > 0.9, "In-phase PDC sum must constructively add to ~1.0 (got {})", peak_sum);
    }

    #[test]
    fn all_stock_devices_process_real_audible_audio() {
        let sr = 48000.0;
        let n = 2048;
        let mut rng = Rng::new(42);
        let impulse_noise: Vec<f32> = (0..n)
            .map(|i| {
                let s = (i as f64 * 440.0 * TWO_PI / sr).sin() * 0.45
                    + (i as f64 * 3200.0 * TWO_PI / sr).sin() * 0.25
                    + rng.next_bipolar() * 0.08;
                s as f32
            })
            .collect();

        // Capture dry baseline
        let mut dry_eng = Engine::new(sr);
        load_stereo_clip(&mut dry_eng, 1, &impulse_noise, &impulse_noise);
        dry_eng.add_placement(0, 1, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0);
        dry_eng.transport.playing = true;
        let mut dry_l = Vec::new();
        for _ in 0..16 {
            dry_eng.process(128);
            dry_l.extend_from_slice(&dry_eng.io_out_l[..128]);
        }
        assert!(rms(&dry_l) > 0.25, "dry baseline must be audible");

        // Test every insert effect device modifies signal audibly & without NaN
        let fx_configs: &[(DeviceKind, &[(u32, f64)])] = &[
            (DeviceKind::WaveSculpt, &[(0, 0.6), (1, 0.5), (2, 0.7)]),
            (DeviceKind::Eq, &[(12, 6.0), (32, -8.0)]), // SUB +6dB, PRES -8dB
            (DeviceKind::Compressor, &[(0, -24.0), (1, 8.0), (2, 0.002)]),
            (DeviceKind::Limiter, &[(0, -3.0), (1, 9.0)]),
            (DeviceKind::Reverb, &[(0, 3.0), (1, 0.6)]),
            (DeviceKind::Delay, &[(0, 0.015), (1, 0.5), (2, 0.6)]),
            (DeviceKind::Saturator, &[(0, 0.8), (1, 0.9), (2, 1.0)]),
            (DeviceKind::Pitch, &[(0, 7.0), (5, 1.0)]),
            (DeviceKind::Modulator, &[(0, 4.0), (1, 0.9), (2, 0.8)]),
            (DeviceKind::Spatial, &[(0, 75.0), (1, 20.0), (2, 2.0)]),
            (DeviceKind::Filter, &[(0, 800.0), (1, 3.0), (2, 0.0)]),
            (DeviceKind::Script, &[(0, 0.7), (1, 1500.0), (5, 1.0)]),
        ];

        for &(kind, params) in fx_configs {
            let mut eng = Engine::new(sr);
            load_stereo_clip(&mut eng, 1, &impulse_noise, &impulse_noise);
            eng.add_placement(0, 1, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0);
            assert!(eng.add_device(0, 1, kind, -1));
            for &(pid, val) in params {
                assert!(eng.set_device_param(0, 1, pid, val));
            }
            eng.transport.playing = true;
            let mut wet_l = Vec::new();
            let mut wet_r = Vec::new();
            let blocks = if kind == DeviceKind::Pitch { 32 } else { 16 };
            for _ in 0..blocks {
                eng.process(128);
                wet_l.extend_from_slice(&eng.io_out_l[..128]);
                wet_r.extend_from_slice(&eng.io_out_r[..128]);
            }
            assert!(wet_l.iter().all(|x| x.is_finite()), "{:?} produced non-finite L", kind);
            assert!(wet_r.iter().all(|x| x.is_finite()), "{:?} produced non-finite R", kind);
            let eval_l = if kind == DeviceKind::Pitch { &wet_l[2048..] } else { &wet_l[..] };
            let eval_r = if kind == DeviceKind::Pitch { &wet_r[2048..] } else { &wet_r[..] };
            let wet_rms = rms(eval_l).max(rms(eval_r));
            assert!(wet_rms > 0.05, "{:?} produced near-silent output: {}", kind, wet_rms);

            let diff_sq: f64 = dry_l
                .iter()
                .zip(eval_l.iter())
                .map(|(&a, &b)| ((a - b) as f64).powi(2))
                .sum();
            let diff_rms = (diff_sq / dry_l.len() as f64).sqrt();
            assert!(
                diff_rms > 0.01,
                "{:?} did not audibly process signal (diff_rms={})",
                kind,
                diff_rms
            );

            if kind == DeviceKind::Compressor {
                assert!(eng.meter.telemetry[17] < -0.5, "Compressor GR telemetry must be negative");
            }
            if kind == DeviceKind::Limiter {
                let ceiling_lin = crate::math::db_to_lin(-3.0) as f32 + 1e-4;
                let max_out = wet_l.iter().chain(wet_r.iter()).fold(0.0_f32, |m, &x| m.max(x.abs()));
                assert!(max_out <= ceiling_lin, "Limiter exceeded ceiling: {} > {}", max_out, ceiling_lin);
                assert!(eng.meter.telemetry[18] < -0.5, "Limiter GR telemetry must be negative");
            }
        }
    }

    #[test]
    fn instruments_synth_stack_isolation_drums_and_sampler() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);

        // 1. Poly Synth per-voice filter/pan isolation (stack() test)
        assert!(eng.create_track(1));
        assert!(eng.add_device(1, 1, DeviceKind::Synth, -1));
        // Voice A hard left with 300Hz LPF; Voice B hard right with 12kHz LPF
        assert!(eng.synth_note_on(1, 48, 0.9, 0.5, 0, 300.0, 0.0, -1.0, 1.0));
        assert!(eng.synth_note_on(1, 72, 0.9, 0.5, 4, 12000.0, 0.0, 1.0, 1.0));
        let mut sl = Vec::new();
        let mut sr_v = Vec::new();
        for _ in 0..16 {
            eng.process(128);
            sl.extend_from_slice(&eng.io_out_l[..128]);
            sr_v.extend_from_slice(&eng.io_out_r[..128]);
        }
        assert!(rms(&sl) > 0.03 && rms(&sr_v) > 0.03, "Both isolated synth voices must be audible");
        // Verify L and R signals are genuinely independent (not clobbered mono)
        let lr_diff: f64 = sl.iter().zip(sr_v.iter()).map(|(&a, &b)| ((a - b) as f64).abs()).sum();
        assert!(lr_diff > 10.0, "Isolated pan/filter voices must remain distinct in L/R");

        // 2. Drum Synth + Hi-Hat Choke
        eng.reset();
        assert!(eng.create_track(2));
        assert!(eng.add_device(2, 1, DeviceKind::Drums, -1));
        assert!(eng.drum_trigger(2, 0, 1.0, 0.0, 0.0, 1.0)); // Kick
        assert!(eng.drum_trigger(2, 1, 0.9, 0.0, 0.0, 1.0)); // Snare
        let mut dl = Vec::new();
        for _ in 0..8 {
            eng.process(128);
            dl.extend_from_slice(&eng.io_out_l[..128]);
        }
        assert!(rms(&dl) > 0.1, "Drum synth must produce punchy audible output");

        // 3. Multi-Zone Sampler
        eng.reset();
        let sample = make_sine(sr, 261.63, 4800, 0.7);
        load_stereo_clip(&mut eng, 99, &sample, &sample);
        assert!(eng.create_track(3));
        assert!(eng.add_device(3, 1, DeviceKind::Sampler, -1));
        assert!(eng.sampler_add_zone(3, 99, 48, 72, 60, 0.0, 1.0, 0.0, 0.0, false, 0.0, 0.0));
        assert!(eng.sampler_note_on(3, 67, 0.9, 0.0)); // pitched up a fifth
        let mut mpl = Vec::new();
        for _ in 0..8 {
            eng.process(128);
            mpl.extend_from_slice(&eng.io_out_l[..128]);
        }
        assert!(rms(&mpl) > 0.15, "Multi-zone sampler must play pitched zone audibly");
    }

    #[test]
    fn sidechain_compressor_ducks_target_from_key_bus() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let pad = make_sine(sr, 440.0, 9600, 0.25);
        let kick = make_sine(sr, 80.0, 9600, 0.95);
        load_stereo_clip(&mut eng, 1, &pad, &pad);
        load_stereo_clip(&mut eng, 2, &kick, &kick);

        // Track 1: Sidechain key (muted ghost kick!)
        assert!(eng.create_track(1));
        eng.add_placement(1, 2, 0.0, 0.0, 0.2, 0.0, 0.0, 1.0);
        eng.set_track_strip_field(1, 7, 1.0); // muted

        // Track 2: Pad keyed by Track 1 sidechain
        assert!(eng.create_track(2));
        eng.add_placement(2, 1, 0.0, 0.0, 0.2, 0.0, 0.0, 1.0);
        eng.set_track_strip_field(2, 13, 1.0); // sidechainSource = track 1
        assert!(eng.add_device(2, 1, DeviceKind::Compressor, -1));
        eng.set_device_param(2, 1, 0, -24.0); // threshold
        eng.set_device_param(2, 1, 1, 10.0);  // ratio
        eng.set_device_param(2, 1, 2, 0.001); // fast attack
        eng.set_device_param(2, 1, 10, 1.0);  // use_sidechain = true

        eng.transport.playing = true;
        let mut out = Vec::new();
        for _ in 0..32 {
            eng.process(128);
            out.extend_from_slice(&eng.io_out_l[..128]);
        }
        let ducked_rms = rms(&out[2048..]);
        assert!(
            ducked_rms < 0.08,
            "Sidechain key must strongly duck pad (rms={})",
            ducked_rms
        );
    }

    #[test]
    fn automation_lane_evaluates_sample_accurately() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let dc_tone = make_sine(sr, 1000.0, 48000, 0.5);
        load_stereo_clip(&mut eng, 1, &dc_tone, &dc_tone);
        eng.add_placement(0, 1, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0);

        // Ramp Master volume from 0.0 at t=0.0s to 1.0 at t=0.5s
        eng.add_automation_point(0, Target::Volume, 0, 0, 0.0, 0.0, 0.0);
        eng.add_automation_point(0, Target::Volume, 0, 0, 0.5, 1.0, 0.0);
        eng.transport.playing = true;

        let mut early = Vec::new();
        let mut late = Vec::new();
        for blk in 0..200 {
            eng.process(128);
            if blk < 8 {
                early.extend_from_slice(&eng.io_out_l[..128]);
            } else if blk >= 180 {
                late.extend_from_slice(&eng.io_out_l[..128]);
            }
        }
        assert!(rms(&early) < 0.03, "Early automated volume should be near zero");
        assert!(rms(&late) > 0.30, "Late automated volume should ramp to full");
    }

    #[test]
    fn telemetry_lufs_phase_and_cliff_free_128_bin_fft() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let frames = 48000 * 2; // 2 seconds
        let mut rng = Rng::new(0x12345678);
        let white: Vec<f32> = (0..frames).map(|_| (rng.next_bipolar() * 0.25) as f32).collect();
        load_stereo_clip(&mut eng, 1, &white, &white);
        eng.add_placement(0, 1, 0.0, 0.0, 2.0, 0.0, 0.0, 1.0);
        eng.transport.playing = true;

        for _ in 0..(frames / 128) {
            eng.process(128);
        }

        assert_eq!(eng.meter.telemetry.len(), TELEMETRY_LEN);
        let lufs_m = eng.meter.telemetry[10];
        let lufs_i = eng.meter.telemetry[12];
        let phase = eng.meter.telemetry[16];
        assert!(lufs_m > -35.0 && lufs_m < -5.0, "LUFS-M out of range: {}", lufs_m);
        assert!(lufs_i > -35.0 && lufs_i < -5.0, "LUFS-I out of range: {}", lufs_i);
        assert!(phase > 0.95, "Mono-identical stereo white noise should have phase ~+1.0: {}", phase);

        // Verify ZERO mid-band cliff across bins 20..100 on broadband white noise
        let spec = &eng.meter.telemetry[SPECTRUM_OFFSET..SPECTRUM_OFFSET + SPECTRUM_BINS];
        let mut max_step = 0.0_f32;
        for i in 20..100 {
            let step = (spec[i + 1] - spec[i]).abs();
            if step > max_step {
                max_step = step;
            }
        }
        assert!(
            max_step < 6.0,
            "Mid-band FFT cliff detected! max adjacent bin jump = {:.2} dB",
            max_step
        );
    }

    #[test]
    fn offline_wav_and_flac_bounce_produce_valid_headers() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let tone = make_sine(sr, 440.0, 4800, 0.4);
        load_stereo_clip(&mut eng, 1, &tone, &tone);
        eng.add_placement(0, 1, 0.0, 0.0, 0.1, 0.0, 0.0, 1.0);

        let wav_len = eng.render_offline(0.0, 0.05, 0);
        assert!(wav_len > 44);
        assert_eq!(&eng.bounce_bytes[0..4], b"RIFF");
        assert_eq!(&eng.bounce_bytes[8..12], b"WAVE");

        let flac_len = eng.render_offline(0.0, 0.05, 3);
        assert!(flac_len > 64);
        assert_eq!(&eng.bounce_bytes[0..4], b"fLaC");
    }

    #[test]
    fn reset_clears_clips_tracks_pdc_across_10_cycles() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let audio = make_sine(sr, 330.0, 24000, 0.5);

        for cycle in 0..10 {
            load_stereo_clip(&mut eng, 1, &audio, &audio);
            assert!(eng.clips.byte_len() >= 24000 * 8);
            for t in 1..=5 {
                assert!(eng.create_track(t));
                eng.add_placement(t, 1, 0.0, 0.0, 0.5, 0.0, 0.0, 1.0);
                eng.add_device(t, 1, DeviceKind::Eq, -1);
                eng.set_device_param(t, 1, 0, 1.0); // Linear-Phase PDC
            }
            eng.add_device(0, 1, DeviceKind::Limiter, -1);
            assert!(eng.pdc.total_pdc > 0);

            eng.transport.playing = true;
            for _ in 0..16 {
                eng.process(128);
            }

            eng.reset();
            assert_eq!(eng.clips.byte_len(), 0, "cycle {} leaked clip bytes", cycle);
            assert_eq!(eng.tracks.len(), 1, "cycle {} did not prune non-master tracks", cycle);
            assert_eq!(eng.tracks[0].placements.len(), 0);
            assert_eq!(eng.tracks[0].slots.len(), 0);
            assert_eq!(eng.tracks[0].lanes.len(), 0);
            assert_eq!(eng.pdc.total_pdc, 0);
            assert!(!eng.transport.playing);
        }
    }

    #[test]
    fn master_4band_eq_and_linear_phase_boost() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let sub = make_sine(sr, 60.0, 9600, 0.25);
        let air = make_sine(sr, 10000.0, 9600, 0.25);
        let mix: Vec<f32> = sub.iter().zip(air.iter()).map(|(a, b)| a + b).collect();
        load_stereo_clip(&mut eng, 1, &mix, &mix);
        eng.add_placement(0, 1, 0.0, 0.0, 0.2, 0.0, 0.0, 1.0);
        eng.add_device(0, 1, DeviceKind::Eq, -1);
        eng.set_device_param(0, 1, 1, 1.0); // master_mode = 4-band
        eng.set_device_param(0, 1, 12, 6.0); // band 0 (SUB 60Hz) +6 dB
        eng.set_device_param(0, 1, 42, -6.0); // band 3 (AIR 10kHz) -6 dB

        let mag_sub = eng.eq_magnitude_db(0, 1, 60.0);
        let mag_air = eng.eq_magnitude_db(0, 1, 10000.0);
        assert!(mag_sub > 2.5, "SUB 60Hz should boost (got {:.2} dB)", mag_sub);
        assert!(mag_air < -2.5, "AIR 10kHz should cut (got {:.2} dB)", mag_air);

        // Linear-phase non-flat FIR test
        eng.set_device_param(0, 1, 0, 1.0);
        assert_eq!(eng.pdc.total_pdc, 115);
        eng.transport.playing = true;
        let mut out = Vec::new();
        for _ in 0..32 {
            eng.process(128);
            out.extend_from_slice(&eng.io_out_l[..128]);
        }
        assert!(out.iter().all(|x| x.is_finite()));
        assert!(rms(&out[512..]) > 0.2, "Linear-phase EQ must output finite audible audio");
    }

    #[test]
    fn channel_strip_hpf_pan_width_mono_dim_and_aux_send() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let sub40 = make_sine(sr, 40.0, 9600, 0.5);
        let hi2k = make_sine(sr, 2000.0, 9600, 0.5);
        load_stereo_clip(&mut eng, 1, &sub40, &sub40);
        load_stereo_clip(&mut eng, 2, &hi2k, &hi2k);

        // HPF at 200Hz strongly attenuates 40Hz sub
        eng.create_track(1);
        eng.add_placement(1, 1, 0.0, 0.0, 0.2, 0.0, 0.0, 1.0);
        eng.set_track_strip_field(1, 3, 200.0); // hpfHz = 200
        eng.transport.playing = true;
        let mut sub_out = Vec::new();
        for _ in 0..24 {
            eng.process(128);
            sub_out.extend_from_slice(&eng.io_out_l[..128]);
        }
        assert!(rms(&sub_out[1024..]) < 0.04, "200Hz HPF must attenuate 40Hz sub");

        // Hard left pan + master dim (-12 dB) + aux send A -> Reverb bus
        eng.reset();
        load_stereo_clip(&mut eng, 2, &hi2k, &hi2k);
        eng.create_track(1); // Dry source
        eng.create_track(2); // Aux A Reverb bus
        eng.assign_aux(2, -1);
        eng.add_device(2, 1, DeviceKind::Reverb, -1);
        eng.set_device_param(2, 1, 1, 1.0); // 100% wet aux reverb
        eng.add_placement(1, 2, 0.0, 0.0, 0.2, 0.0, 0.0, 1.0);
        eng.set_track_strip_field(1, 1, -1.0); // hard left pan
        eng.set_track_strip_field(1, 10, 0.8); // sendA = 0.8
        eng.transport.playing = true;

        let mut out_l = Vec::new();
        let mut out_r = Vec::new();
        for _ in 0..24 {
            eng.process(128);
            out_l.extend_from_slice(&eng.io_out_l[..128]);
            out_r.extend_from_slice(&eng.io_out_r[..128]);
        }
        // Left has direct + aux reverb; Right has aux reverb only (non-zero!)
        assert!(rms(&out_l) > rms(&out_r) * 2.0, "Hard-left source must dominate L");
        assert!(rms(&out_r) > 0.005, "Aux A Reverb send must feed stereo tail to R");

        // Master Dim (-12 dB -> ~0.25x amplitude)
        let full_rms = rms(&out_l[1024..]);
        eng.set_track_strip_field(0, 9, 1.0); // dim = true
        eng.transport.seek_sec(0.0);
        let mut dim_l = Vec::new();
        for _ in 0..24 {
            eng.process(128);
            dim_l.extend_from_slice(&eng.io_out_l[..128]);
        }
        let dim_rms = rms(&dim_l[1024..]);
        assert!(
            dim_rms < full_rms * 0.35 && dim_rms > full_rms * 0.15,
            "Master DIM must attenuate ~12 dB (full={}, dim={})",
            full_rms,
            dim_rms
        );
    }

    #[test]
    fn lufs_auto_match_adjusts_master_loudness() {
        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let quiet = make_sine(sr, 997.0, 48000, 0.05);
        load_stereo_clip(&mut eng, 1, &quiet, &quiet);
        eng.add_placement(0, 1, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0);
        eng.add_device(0, 1, DeviceKind::Limiter, -1);
        eng.transport.playing = true;
        for _ in 0..200 {
            eng.process(128);
        }
        let before = eng.meter.lufs_m;
        let delta = eng.match_lufs(-14.0);
        assert!(delta > 5.0, "Quiet signal should get positive makeup gain (before={}, delta={})", before, delta);
        assert!(eng.get_device_param(0, 1, 1) > 5.0, "Limiter drive should absorb positive match delta");
    }

    #[test]
    fn flacenc_real_lpc_compression_and_claxon_bit_exact_roundtrip() {
        let sr = 48000u32;
        let frames = 48000usize; // 1.0 second stereo musical chord
        let mut left = Vec::with_capacity(frames);
        let mut right = Vec::with_capacity(frames);
        for i in 0..frames {
            let t = i as f64 / sr as f64;
            let env = (t * 2.5).min(1.0) * (1.0 - 0.15 * t);
            let l = ((t * 220.0 * TWO_PI).sin() * 0.35
                + (t * 277.18 * TWO_PI).sin() * 0.25
                + (t * 329.63 * TWO_PI).sin() * 0.20)
                * env;
            let r = ((t * 220.0 * TWO_PI).sin() * 0.32
                + (t * 277.18 * TWO_PI).sin() * 0.24
                + (t * 329.63 * TWO_PI).sin() * 0.22)
                * env;
            left.push(l as f32);
            right.push(r as f32);
        }

        for bit_depth in [16u16, 24u16] {
            let flac = crate::bounce::encode_flac(&left, &right, sr, bit_depth);
            assert_eq!(&flac[0..4], b"fLaC", "Must start with fLaC magic");
            let raw_pcm_bytes = frames * 2 * (bit_depth as usize / 8);
            let ratio = flac.len() as f64 / raw_pcm_bytes as f64;
            assert!(
                ratio < 0.65,
                "{}-bit FLAC must achieve real LPC+Rice compression (ratio={:.3}, flac={} B, raw={} B)",
                bit_depth,
                ratio,
                flac.len(),
                raw_pcm_bytes
            );

            // Decode with independent claxon FLAC decoder to verify spec validity & bit-exact parity
            let mut reader = claxon::FlacReader::new(std::io::Cursor::new(&flac))
                .expect("claxon must decode emitted FLAC cleanly");
            let info = reader.streaminfo();
            assert_eq!(info.sample_rate, sr);
            assert_eq!(info.channels, 2);
            assert_eq!(info.bits_per_sample, bit_depth as u32);
            assert_eq!(info.samples, Some(frames as u64));

            let decoded: Vec<i32> = reader.samples().map(|s| s.expect("valid sample")).collect();
            assert_eq!(decoded.len(), frames * 2);

            let scale = if bit_depth == 16 { 32767.0 } else { 8388607.0 };
            let mut max_err = 0.0_f64;
            for i in 0..frames {
                let dl = decoded[i * 2] as f64 / scale;
                let dr = decoded[i * 2 + 1] as f64 / scale;
                max_err = max_err
                    .max((dl - left[i] as f64).abs())
                    .max((dr - right[i] as f64).abs());
            }
            // Quantization + TPDF dither error must stay <= 2 LSB
            let max_allowed = 2.5 / scale;
            assert!(
                max_err <= max_allowed,
                "{}-bit FLAC round-trip max error {:e} > {:e}",
                bit_depth,
                max_err,
                max_allowed
            );
        }
    }

    #[test]
    fn pitch_phase_locked_stft_shifts_polyphonic_chord_decoupled_from_time_ratio() {
        use rustfft::{num_complex::Complex, FftPlanner};

        let sr = 48000.0;
        let frames = 16384;
        // Polyphonic A-major triad (440 Hz, 554.37 Hz, 659.25 Hz)
        let chord: Vec<f32> = (0..frames)
            .map(|i| {
                let t = i as f64 / sr;
                (((t * 440.0 * TWO_PI).sin()
                    + (t * 554.365 * TWO_PI).sin()
                    + (t * 659.255 * TWO_PI).sin())
                    * 0.25) as f32
            })
            .collect();

        let mut eng = Engine::new(sr);
        load_stereo_clip(&mut eng, 1, &chord, &chord);
        eng.add_placement(0, 1, 0.0, 0.0, frames as f64 / sr, 0.0, 0.0, 1.0);
        eng.add_device(0, 1, DeviceKind::Pitch, -1);
        // Shift +7 semitones (perfect fifth -> ~1.4983x: 659.25 Hz, 830.61 Hz, 987.77 Hz)
        eng.set_device_param(0, 1, 0, 7.0);
        // Set time_ratio = 1.5 to verify it NEVER couples into pitch shift!
        eng.set_device_param(0, 1, 3, 1.5);
        eng.set_device_param(0, 1, 5, 1.0);
        assert_eq!(eng.pdc.total_pdc, crate::devices::pitch::PITCH_LATENCY_SAMPLES);

        eng.transport.playing = true;
        let mut out_l = Vec::with_capacity(frames);
        for _ in 0..(frames / 128) {
            eng.process(128);
            out_l.extend_from_slice(&eng.io_out_l[..128]);
        }

        // Compute steady-state 4096-pt FFT spectrum on shifted output (after latency warmup)
        let n_fft = 4096;
        let start = 4096;
        let mut planner = FftPlanner::<f64>::new();
        let fft = planner.plan_fft_forward(n_fft);
        let mut buf: Vec<Complex<f64>> = (0..n_fft)
            .map(|i| {
                let w = 0.5 * (1.0 - (TWO_PI * i as f64 / n_fft as f64).cos());
                Complex::new(out_l[start + i] as f64 * w, 0.0)
            })
            .collect();
        fft.process(&mut buf);

        let bin_hz = sr / n_fft as f64;
        let energy_near = |hz: f64| -> f64 {
            let center = (hz / bin_hz).round() as usize;
            let lo = center.saturating_sub(2);
            let hi = (center + 2).min(n_fft / 2);
            (lo..=hi).map(|k| buf[k].norm()).fold(0.0_f64, f64::max)
        };

        // Every shifted chord tone must have strong coherent spectral energy, and original 440 Hz must be gone!
        let e_orig_440 = energy_near(440.0);
        let e_659 = energy_near(659.255);
        let e_831 = energy_near(830.609);
        let e_988 = energy_near(987.767);
        assert!(
            e_659 > e_orig_440 * 5.0 && e_831 > e_orig_440 * 5.0 && e_988 > e_orig_440 * 5.0,
            "Polyphonic +7st pitch shift missed target peaks: 440={:.2}, 659={:.2}, 831={:.2}, 988={:.2}",
            e_orig_440,
            e_659,
            e_831,
            e_988
        );
    }

    #[test]
    fn per_track_external_slot_processes_non_master_track_with_exact_pdc() {
        fn mock_clap_bridge(
            track_id: u32,
            slot_id: u32,
            in_l: &[f32],
            in_r: &[f32],
            out_l: &mut [f32],
            out_r: &mut [f32],
        ) -> bool {
            if track_id == 1 && slot_id == 77 {
                // Exact unity pass-through proving track 1 non-master routing
                out_l.copy_from_slice(in_l);
                out_r.copy_from_slice(in_r);
                true
            } else {
                false
            }
        }

        crate::devices::external::set_native_external_hook(Some(mock_clap_bridge));

        let sr = 48000.0;
        let mut eng = Engine::new(sr);
        let tone = make_sine(sr, 440.0, 4800, 0.5);
        load_stereo_clip(&mut eng, 1, &tone, &tone);

        assert!(eng.create_track(1));
        assert!(eng.create_track(2));

        // Track 1: External CLAP slot reporting 72 samples latency
        assert!(eng.add_device(1, 77, DeviceKind::External, -1));
        assert!(eng.set_device_param(1, 77, 2, 72.0)); // latency = 72
        assert!(eng.set_device_param(1, 77, 3, 1.0)); // active = true
        assert_eq!(eng.pdc.total_pdc, 72);

        // Track 2: Dry inverted polarity -> should automatically get 72-sample PDC delay
        assert!(eng.set_track_strip_field(2, 5, 1.0));

        eng.add_placement(1, 1, 0.0, 0.0, 0.1, 0.0, 0.0, 1.0);
        eng.add_placement(2, 1, 0.0, 0.0, 0.1, 0.0, 0.0, 1.0);
        eng.transport.playing = true;

        for _ in 0..8 {
            eng.process(128);
        }
        let mut peak_res = 0.0_f64;
        for _ in 0..8 {
            eng.process(128);
            for i in 0..128 {
                peak_res = peak_res.max((eng.io_out_l[i] as f64).abs());
            }
        }
        // Track 1 has external 0-delay unity mock + Track 2 has 72-sample PDC delay -> they should NOT cancel
        // (proving PDC actually delayed Track 2 by 72 samples for Track 1's reported external latency!)
        assert!(peak_res > 0.25, "External slot PDC delay must shift dry track relative to 0-sample mock");

        // Now verify track 1 alone passes audible processed audio through non-master external bridge
        eng.set_track_strip_field(2, 7, 1.0); // mute track 2
        eng.transport.seek_sec(0.0);
        let mut t1_out = Vec::new();
        for _ in 0..8 {
            eng.process(128);
            t1_out.extend_from_slice(&eng.io_out_l[..128]);
        }
        assert!(rms(&t1_out) > 0.25, "Non-master external slot must output processed audio");

        crate::devices::external::set_native_external_hook(None);
    }
}
