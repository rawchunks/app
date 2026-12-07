use crate::devices::Context;
use crate::math::{clamp, flush_denormal, FilterKind, Rng, Svf, TWO_PI};
use core::f64::consts::PI;

pub const DRUM_VOICES: usize = 16;

#[derive(Clone, Copy, Debug)]
struct DrumVoice {
    active: bool,
    kind: u8,
    age_samps: usize,
    velocity: f64,
    pan: f64,
    tune_mult: f64,
    decay_scale: f64,
    phase: f64,
    phase2: f64,
    metallic: [f64; 6],
    amp_env: f64,
    pitch_env: f64,
    noise_env: f64,
    flt: Svf,
}

impl Default for DrumVoice {
    fn default() -> Self {
        Self {
            active: false,
            kind: 0,
            age_samps: 0,
            velocity: 0.8,
            pan: 0.0,
            tune_mult: 1.0,
            decay_scale: 1.0,
            phase: 0.0,
            phase2: 0.0,
            metallic: [0.0; 6],
            amp_env: 0.0,
            pitch_env: 0.0,
            noise_env: 0.0,
            flt: Svf::new(),
        }
    }
}

// TR-808 / 909 metallic square-wave cluster frequencies (Hz)
const HAT_FREQS: [f64; 6] = [205.3, 304.4, 369.6, 522.7, 540.0, 800.0];

/// 16-Voice Hybrid 808 / 909 / Acoustic Drum Synthesizer with choke groups (hat choke).
/// Voice map: 0=bd, 1=sd, 2=hh, 3=oh, 4=cp, 5=rim, 6=lt, 7=mt, 8=ht,
/// 9=ride, 10=crash, 11=cowbell, 12=clav, 13=shaker, 14=perc, 15=sub.
pub struct Drums {
    sr: f64,
    pub kit: u32, // 0=808, 1=909, 2=Acoustic
    pub tune_semi: f64,
    pub decay_scale: f64,
    pub drive: f64,
    pub gain: f64,

    voices: [DrumVoice; DRUM_VOICES],
    rng: Rng,
}

impl Drums {
    pub fn new(sr: f64) -> Self {
        Self {
            sr: sr.max(8000.0),
            kit: 0,
            tune_semi: 0.0,
            decay_scale: 1.0,
            drive: 0.1,
            gain: 0.85,
            voices: [DrumVoice::default(); DRUM_VOICES],
            rng: Rng::new(0x8080_9090_d407_1234),
        }
    }

    pub fn active_voices(&self) -> usize {
        self.voices.iter().filter(|v| v.active).count()
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.kit = value.round().clamp(0.0, 2.0) as u32,
            1 => self.tune_semi = clamp(value, -12.0, 12.0),
            2 => self.decay_scale = clamp(value, 0.2, 2.5),
            3 => self.drive = clamp(value, 0.0, 1.0),
            4 => self.gain = clamp(value, 0.0, 2.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.kit as f64,
            1 => self.tune_semi,
            2 => self.decay_scale,
            3 => self.drive,
            4 => self.gain,
            _ => 0.0,
        }
    }

    pub fn trigger(&mut self, voice_id: u32, velocity: f64, pan: f64, tune_semi: f64, decay_scale: f64) {
        let idx = (voice_id as usize).min(DRUM_VOICES - 1);
        // Choke group 1: Closed Hi-Hat (2) chokes Open Hi-Hat (3)
        if idx == 2 {
            self.voices[3].active = false;
            self.voices[3].amp_env = 0.0;
        }
        let v = &mut self.voices[idx];
        v.active = true;
        v.kind = idx as u8;
        v.age_samps = 0;
        v.velocity = clamp(velocity, 0.02, 1.0);
        v.pan = clamp(pan, -1.0, 1.0);
        v.tune_mult = 2.0_f64.powf((self.tune_semi + tune_semi) / 12.0);
        v.decay_scale = clamp(self.decay_scale * decay_scale, 0.15, 3.0);
        v.phase = 0.0;
        v.phase2 = 0.0;
        v.metallic = [0.0; 6];
        v.amp_env = 1.0;
        v.pitch_env = 1.0;
        v.noise_env = 1.0;
        v.flt.reset();

        match idx {
            1 => v.flt.configure(FilterKind::BandPass, 1800.0, 1.1, 0.0, self.sr),
            2 | 3 => v.flt.configure(FilterKind::HighPass, 7200.0, 0.9, 0.0, self.sr),
            4 => v.flt.configure(FilterKind::BandPass, 1350.0, 1.8, 0.0, self.sr),
            5 => v.flt.configure(FilterKind::BandPass, 1650.0, 3.5, 0.0, self.sr),
            9 | 10 => v.flt.configure(FilterKind::HighPass, 4800.0, 0.8, 0.0, self.sr),
            11 => v.flt.configure(FilterKind::BandPass, 1100.0, 2.2, 0.0, self.sr),
            13 => v.flt.configure(FilterKind::BandPass, 6200.0, 1.5, 0.0, self.sr),
            _ => v.flt.configure(FilterKind::LowPass, 14000.0, 0.707, 0.0, self.sr),
        }
    }

    pub fn all_off(&mut self) {
        for v in &mut self.voices {
            v.active = false;
            v.amp_env = 0.0;
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let kit = self.kit;
        let drive_k = 1.0 + self.drive * 3.5;
        let master_g = self.gain * 0.65;

        for v in &mut self.voices {
            if !v.active {
                continue;
            }
            let pan_angle = (v.pan + 1.0) * 0.25 * PI;
            let pan_l = pan_angle.cos();
            let pan_r = pan_angle.sin();
            let v_gain = v.velocity * master_g;

            for i in 0..n {
                let noise = self.rng.next_bipolar();
                let mut sample;

                match v.kind {
                    0 | 15 => {
                        // Kick (808 / 909 / Acoustic) or Sub Boom (15)
                        let base_hz = match (v.kind, kit) {
                            (15, _) => 38.0,
                            (_, 0) => 48.0, // 808
                            (_, 1) => 56.0, // 909
                            _ => 62.0,      // Acoustic
                        } * v.tune_mult;
                        let sweep_hz = if v.kind == 15 { 90.0 } else if kit == 1 { 260.0 } else { 190.0 };
                        let dec_sec = (if v.kind == 15 { 0.65 } else if kit == 0 { 0.42 } else { 0.22 }) * v.decay_scale;
                        let p_dec = (-1.0 / (0.018 * sr)).exp();
                        let a_dec = (-1.0 / (dec_sec * sr)).exp();

                        let freq = base_hz + sweep_hz * v.pitch_env;
                        v.phase = (v.phase + freq / sr) % 1.0;
                        let body = (v.phase * TWO_PI).sin();
                        let click = if v.age_samps < (0.004 * sr) as usize {
                            noise * (1.0 - v.age_samps as f64 / (0.004 * sr)) * 0.4
                        } else {
                            0.0
                        };
                        sample = (body + click) * v.amp_env;
                        v.pitch_env *= p_dec;
                        v.amp_env *= a_dec;
                    }
                    1 => {
                        // Snare (resonant body + filtered noise snap)
                        let f1 = (if kit == 0 { 185.0 } else if kit == 1 { 205.0 } else { 220.0 }) * v.tune_mult;
                        let f2 = f1 * 1.62;
                        v.phase = (v.phase + (f1 + 95.0 * v.pitch_env) / sr) % 1.0;
                        v.phase2 = (v.phase2 + f2 / sr) % 1.0;
                        let body = (0.65 * (v.phase * TWO_PI).sin() + 0.35 * (v.phase2 * TWO_PI).sin()) * v.amp_env;
                        let snap = v.flt.process(noise) * v.noise_env * 1.15;
                        sample = body * 0.55 + snap * 0.75;
                        v.pitch_env *= (-1.0 / (0.012 * sr)).exp();
                        v.amp_env *= (-1.0 / (0.095 * v.decay_scale * sr)).exp();
                        v.noise_env *= (-1.0 / (0.165 * v.decay_scale * sr)).exp();
                    }
                    2 | 3 => {
                        // Closed (2) & Open (3) Hi-Hat (6-oscillator 808/909 metallic bank)
                        let mut met = 0.0;
                        for (m, &hf) in HAT_FREQS.iter().enumerate() {
                            v.metallic[m] = (v.metallic[m] + (hf * v.tune_mult) / sr) % 1.0;
                            met += if v.metallic[m] < 0.5 { 1.0 } else { -1.0 };
                        }
                        let raw = met * 0.14 + noise * 0.45;
                        let dec = if v.kind == 2 { 0.042 } else { 0.34 } * v.decay_scale;
                        sample = v.flt.process(raw) * v.amp_env * 0.85;
                        v.amp_env *= (-1.0 / (dec * sr)).exp();
                    }
                    4 => {
                        // Clap (3 staggered micro-bursts + reverberant tail)
                        let t_ms = (v.age_samps as f64 * 1000.0) / sr;
                        let burst = if t_ms < 10.0 {
                            1.0 - (t_ms / 10.0)
                        } else if t_ms < 20.0 {
                            1.0 - ((t_ms - 10.0) / 10.0)
                        } else if t_ms < 30.0 {
                            1.0 - ((t_ms - 20.0) / 10.0)
                        } else {
                            v.amp_env
                        };
                        sample = v.flt.process(noise) * burst * 1.25;
                        if t_ms >= 30.0 {
                            v.amp_env *= (-1.0 / (0.14 * v.decay_scale * sr)).exp();
                        }
                    }
                    5 | 12 => {
                        // Rimshot (5) / Clave (12)
                        let f = (if v.kind == 5 { 1650.0 } else { 2450.0 }) * v.tune_mult;
                        v.phase = (v.phase + f / sr) % 1.0;
                        let tone = (v.phase * TWO_PI).sin() + if v.kind == 5 { noise * 0.3 } else { 0.0 };
                        sample = v.flt.process(tone) * v.amp_env * 1.1;
                        v.amp_env *= (-1.0 / (0.032 * v.decay_scale * sr)).exp();
                    }
                    6 | 7 | 8 | 14 => {
                        // Low / Mid / High Tom & Perc
                        let base = match v.kind {
                            6 => 85.0,
                            7 => 125.0,
                            8 => 175.0,
                            _ => 290.0,
                        } * v.tune_mult;
                        v.phase = (v.phase + (base + base * 0.9 * v.pitch_env) / sr) % 1.0;
                        sample = (v.phase * TWO_PI).sin() * v.amp_env;
                        v.pitch_env *= (-1.0 / (0.035 * sr)).exp();
                        v.amp_env *= (-1.0 / (0.24 * v.decay_scale * sr)).exp();
                    }
                    9 | 10 => {
                        // Ride (9) / Crash (10)
                        let mut met = 0.0;
                        for (m, &hf) in HAT_FREQS.iter().enumerate() {
                            v.metallic[m] = (v.metallic[m] + (hf * 1.35 * v.tune_mult) / sr) % 1.0;
                            met += (v.metallic[m] * TWO_PI).sin();
                        }
                        let dec = if v.kind == 9 { 0.55 } else { 1.1 } * v.decay_scale;
                        sample = v.flt.process(met * 0.16 + noise * 0.5) * v.amp_env;
                        v.amp_env *= (-1.0 / (dec * sr)).exp();
                    }
                    11 => {
                        // 808 Cowbell (540 Hz + 800 Hz square waves through bandpass)
                        v.phase = (v.phase + (540.0 * v.tune_mult) / sr) % 1.0;
                        v.phase2 = (v.phase2 + (800.0 * v.tune_mult) / sr) % 1.0;
                        let sq = (if v.phase < 0.5 { 1.0 } else { -1.0 })
                            + (if v.phase2 < 0.5 { 1.0 } else { -1.0 });
                        sample = v.flt.process(sq * 0.5) * v.amp_env;
                        v.amp_env *= (-1.0 / (0.19 * v.decay_scale * sr)).exp();
                    }
                    _ => {
                        // Shaker (13)
                        let att = (v.age_samps as f64 / (0.015 * sr)).min(1.0);
                        sample = v.flt.process(noise) * att * v.amp_env * 0.9;
                        if att >= 1.0 {
                            v.amp_env *= (-1.0 / (0.07 * v.decay_scale * sr)).exp();
                        }
                    }
                }

                if self.drive > 1e-4 {
                    sample = (sample * drive_k).tanh() / drive_k.tanh();
                }

                l[i] = flush_denormal(l[i] + sample * v_gain * pan_l);
                r[i] = flush_denormal(r[i] + sample * v_gain * pan_r);
                v.age_samps += 1;

                if v.amp_env < 1e-4 && v.noise_env < 1e-4 && v.age_samps > 64 {
                    v.active = false;
                    break;
                }
            }
        }
    }
}
