use crate::devices::Context;
use crate::math::{clamp, flush_denormal, FilterKind, Svf, TWO_PI};
use core::f64::consts::PI;

pub const MAX_VOICES: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EnvStage {
    Idle,
    Attack,
    Decay,
    Sustain,
    Release,
}

#[derive(Clone, Copy, Debug)]
struct Voice {
    active: bool,
    midi: u8,
    freq: f64,
    velocity: f64,
    phase: f64,
    phase_sub: f64,
    phase_det1: f64,
    phase_det2: f64,
    phase_mod: f64,
    stage: EnvStage,
    env: f64,
    remaining_gate_samps: i64, // -1 for manual noteOn/noteOff, >=0 for timed gate
    age: u64,

    // Per-voice isolated wave/filter/pan/gain state (zero stack() cross-voice clobber!)
    wave: u32,
    lpf_hz: f64,
    hpf_hz: f64,
    pan: f64,
    gain: f64,
    lpf: Svf,
    hpf: Svf,
}

impl Default for Voice {
    fn default() -> Self {
        Self {
            active: false,
            midi: 60,
            freq: 261.625565,
            velocity: 0.8,
            phase: 0.0,
            phase_sub: 0.0,
            phase_det1: 0.0,
            phase_det2: 0.0,
            phase_mod: 0.0,
            stage: EnvStage::Idle,
            env: 0.0,
            remaining_gate_samps: -1,
            age: 0,
            wave: 0,
            lpf_hz: 6000.0,
            hpf_hz: 0.0,
            pan: 0.0,
            gain: 1.0,
            lpf: Svf::new(),
            hpf: Svf::new(),
        }
    }
}

#[inline(always)]
fn poly_blep(t: f64, dt: f64) -> f64 {
    if t < dt {
        let x = t / dt;
        x + x - x * x - 1.0
    } else if t > 1.0 - dt {
        let x = (t - 1.0) / dt;
        x * x + x + x + 1.0
    } else {
        0.0
    }
}

#[inline(always)]
pub fn midi_to_hz(midi: f64) -> f64 {
    440.0 * 2.0_f64.powf((midi - 69.0) / 12.0)
}

/// 64-Voice Polyphonic Synthesizer with PolyBLEP Saw/Square/Triangle/Sine/SuperSaw/WarmRhodes-FM
/// and per-voice isolated ZDF-SVF LPF, HPF, panner, and ADSR envelope for Strudel `stack()`.
pub struct Synth {
    sr: f64,
    pub waveform: u32, // 0=Saw, 1=Square, 2=Triangle, 3=Sine, 4=SuperSaw, 5=WarmRhodesFM
    pub attack: f64,
    pub decay: f64,
    pub sustain: f64,
    pub release: f64,
    pub cutoff: f64,
    pub resonance: f64,
    pub filter_env_amt: f64,
    pub detune_cents: f64,
    pub sub_level: f64,
    pub gain: f64,

    voices: [Voice; MAX_VOICES],
    counter: u64,
}

impl Synth {
    pub fn new(sr: f64) -> Self {
        Self {
            sr: sr.max(8000.0),
            waveform: 0,
            attack: 0.008,
            decay: 0.25,
            sustain: 0.65,
            release: 0.35,
            cutoff: 6000.0,
            resonance: 0.9,
            filter_env_amt: 1800.0,
            detune_cents: 8.0,
            sub_level: 0.15,
            gain: 0.7,
            voices: [Voice::default(); MAX_VOICES],
            counter: 0,
        }
    }

    pub fn active_voices(&self) -> usize {
        self.voices.iter().filter(|v| v.active).count()
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.waveform = value.round().clamp(0.0, 5.0) as u32,
            1 => self.attack = clamp(value, 0.001, 4.0),
            2 => self.decay = clamp(value, 0.005, 4.0),
            3 => self.sustain = clamp(value, 0.0, 1.0),
            4 => self.release = clamp(value, 0.005, 6.0),
            5 => self.cutoff = clamp(value, 40.0, 20000.0),
            6 => self.resonance = clamp(value, 0.5, 12.0),
            7 => self.filter_env_amt = clamp(value, -8000.0, 12000.0),
            8 => self.detune_cents = clamp(value, 0.0, 50.0),
            9 => self.sub_level = clamp(value, 0.0, 1.0),
            10 => self.gain = clamp(value, 0.0, 2.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.waveform as f64,
            1 => self.attack,
            2 => self.decay,
            3 => self.sustain,
            4 => self.release,
            5 => self.cutoff,
            6 => self.resonance,
            7 => self.filter_env_amt,
            8 => self.detune_cents,
            9 => self.sub_level,
            10 => self.gain,
            _ => 0.0,
        }
    }

    /// Trigger a polyphonic voice with optional per-voice wave/LPF/HPF/pan/gain isolation.
    #[allow(clippy::too_many_arguments)]
    pub fn note_on(
        &mut self,
        midi: u8,
        velocity: f64,
        duration_sec: f64,
        wave_override: i32,
        lpf_hz: f64,
        hpf_hz: f64,
        pan: f64,
        gain: f64,
    ) {
        let slot = self
            .voices
            .iter()
            .position(|v| !v.active)
            .unwrap_or_else(|| {
                self.voices
                    .iter()
                    .enumerate()
                    .min_by_key(|(_, v)| v.age)
                    .map(|(i, _)| i)
                    .unwrap_or(0)
            });

        self.counter = self.counter.wrapping_add(1);
        let v = &mut self.voices[slot];
        v.active = true;
        v.midi = midi;
        v.freq = midi_to_hz(midi as f64);
        v.velocity = clamp(velocity, 0.02, 1.0);
        v.phase = 0.0;
        v.phase_sub = 0.0;
        v.phase_det1 = 0.17;
        v.phase_det2 = 0.63;
        v.phase_mod = 0.0;
        v.stage = EnvStage::Attack;
        v.env = 0.0;
        v.remaining_gate_samps = if duration_sec > 0.0 {
            (duration_sec * self.sr).round().max(1.0) as i64
        } else {
            -1
        };
        v.age = self.counter;
        v.wave = if wave_override >= 0 {
            (wave_override as u32).min(5)
        } else {
            self.waveform
        };
        v.lpf_hz = if lpf_hz > 20.0 {
            clamp(lpf_hz, 40.0, 20000.0)
        } else {
            self.cutoff
        };
        v.hpf_hz = if hpf_hz > 20.0 {
            clamp(hpf_hz, 20.0, 12000.0)
        } else {
            0.0
        };
        v.pan = clamp(pan, -1.0, 1.0);
        v.gain = clamp(gain, 0.0, 2.0);
        v.lpf.reset();
        v.hpf.reset();
        v.lpf.configure(FilterKind::LowPass, v.lpf_hz, self.resonance, 0.0, self.sr);
        if v.hpf_hz > 20.0 {
            v.hpf.configure(FilterKind::HighPass, v.hpf_hz, 0.707, 0.0, self.sr);
        }
    }

    pub fn note_off(&mut self, midi: u8) {
        for v in &mut self.voices {
            if v.active && v.midi == midi && v.stage != EnvStage::Release {
                v.stage = EnvStage::Release;
                v.remaining_gate_samps = -1;
            }
        }
    }

    pub fn all_notes_off(&mut self) {
        for v in &mut self.voices {
            v.active = false;
            v.stage = EnvStage::Idle;
            v.env = 0.0;
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let att_step = 1.0 / (self.attack * sr).max(1.0);
        let dec_coef = (-1.0 / (self.decay * sr).max(1.0)).exp();
        let rel_coef = (-1.0 / (self.release * sr).max(1.0)).exp();
        let det_ratio = 2.0_f64.powf(self.detune_cents / 1200.0);
        let master_g = self.gain * 0.28;

        for v in &mut self.voices {
            if !v.active {
                continue;
            }
            let dt = v.freq / sr;
            let dt_sub = dt * 0.5;
            let dt_d1 = dt * det_ratio;
            let dt_d2 = dt / det_ratio;
            let dt_mod = dt * 3.0; // FM tine harmonic ratio

            let pan_angle = (v.pan + 1.0) * 0.25 * PI;
            let pan_l = pan_angle.cos();
            let pan_r = pan_angle.sin();
            let v_scale = v.velocity * v.gain * master_g;

            for i in 0..n {
                // Timed note gate release
                if v.remaining_gate_samps > 0 {
                    v.remaining_gate_samps -= 1;
                    if v.remaining_gate_samps == 0 && v.stage != EnvStage::Release {
                        v.stage = EnvStage::Release;
                    }
                }

                // ADSR envelope
                match v.stage {
                    EnvStage::Idle => {
                        v.active = false;
                        break;
                    }
                    EnvStage::Attack => {
                        v.env += att_step;
                        if v.env >= 1.0 {
                            v.env = 1.0;
                            v.stage = EnvStage::Decay;
                        }
                    }
                    EnvStage::Decay => {
                        v.env = self.sustain + (v.env - self.sustain) * dec_coef;
                        if (v.env - self.sustain).abs() < 1e-4 {
                            v.env = self.sustain;
                            v.stage = EnvStage::Sustain;
                        }
                    }
                    EnvStage::Sustain => {}
                    EnvStage::Release => {
                        v.env *= rel_coef;
                        if v.env < 1e-5 {
                            v.env = 0.0;
                            v.active = false;
                            v.stage = EnvStage::Idle;
                            break;
                        }
                    }
                }

                // Bandlimited oscillator core
                v.phase = (v.phase + dt) % 1.0;
                v.phase_sub = (v.phase_sub + dt_sub) % 1.0;
                let mut osc = match v.wave {
                    0 => {
                        // PolyBLEP Sawtooth
                        let raw = 2.0 * v.phase - 1.0;
                        raw - poly_blep(v.phase, dt)
                    }
                    1 => {
                        // PolyBLEP Square
                        let raw = if v.phase < 0.5 { 1.0 } else { -1.0 };
                        raw + poly_blep(v.phase, dt) - poly_blep((v.phase + 0.5) % 1.0, dt)
                    }
                    2 => {
                        // Triangle
                        1.0 - 4.0 * (v.phase - 0.5).abs()
                    }
                    3 => {
                        // Pure Sine
                        (v.phase * TWO_PI).sin()
                    }
                    4 => {
                        // 3-Oscillator SuperSaw
                        v.phase_det1 = (v.phase_det1 + dt_d1) % 1.0;
                        v.phase_det2 = (v.phase_det2 + dt_d2) % 1.0;
                        let s0 = (2.0 * v.phase - 1.0) - poly_blep(v.phase, dt);
                        let s1 = (2.0 * v.phase_det1 - 1.0) - poly_blep(v.phase_det1, dt_d1);
                        let s2 = (2.0 * v.phase_det2 - 1.0) - poly_blep(v.phase_det2, dt_d2);
                        0.45 * s0 + 0.35 * s1 + 0.35 * s2
                    }
                    _ => {
                        // Warm Rhodes FM (carrier sine + decaying 3:1 bell tine modulator)
                        v.phase_mod = (v.phase_mod + dt_mod) % 1.0;
                        let mod_idx = 0.85 * v.velocity * v.env * v.env;
                        let fm = (v.phase * TWO_PI + mod_idx * (v.phase_mod * TWO_PI).sin()).sin();
                        let body = (v.phase * TWO_PI).sin();
                        0.65 * fm + 0.35 * body
                    }
                };

                if self.sub_level > 1e-4 && v.wave != 5 {
                    osc += (v.phase_sub * TWO_PI).sin() * self.sub_level;
                }

                // Per-voice isolated filter modulation every 8 samples
                if (i & 7) == 0 {
                    let fc = clamp(v.lpf_hz + self.filter_env_amt * v.env, 40.0, sr * 0.45);
                    v.lpf.configure(FilterKind::LowPass, fc, self.resonance, 0.0, sr);
                }

                let mut sig = v.lpf.process(osc);
                if v.hpf_hz > 20.0 {
                    sig = v.hpf.process(sig);
                }
                sig *= v.env * v_scale;

                l[i] = flush_denormal(l[i] + sig * pan_l);
                r[i] = flush_denormal(r[i] + sig * pan_r);
            }
        }
    }
}
