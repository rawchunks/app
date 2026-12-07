use crate::devices::Context;
use crate::math::{clamp, flush_denormal, DelayLine};
use core::f64::consts::PI;

const LINES: usize = 8;
// Mutually prime FDN delay lengths at 48 kHz (scaled dynamically to sample rate)
const BASE_PRIMES: [usize; LINES] = [1129, 1361, 1607, 1871, 2137, 2411, 2713, 3023];
const DIFF_PRIMES: [usize; 4] = [149, 211, 307, 431];

/// 8-Line Householder Feedback Delay Network Reverb with pre-delay, 4-stage input diffusion,
/// HF damping, freeze, shimmer, width, and input-keyed ducking.
pub struct Reverb {
    pub decay_sec: f64,
    pub wet: f64,
    pub damp_hz: f64,
    pub predelay_ms: f64,
    pub size: f64,
    pub width: f64,
    pub shimmer: f64,
    pub freeze: bool,
    pub duck: f64,

    pre_l: DelayLine,
    pre_r: DelayLine,
    diff: [DelayLine; 4],
    lines: [DelayLine; LINES],
    damp_state: [f64; LINES],
    shimmer_phase: f64,
    duck_env: f64,
}

impl Reverb {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let scale = s / 48000.0;
        let max_pre = ((s * 0.2) as usize).max(64);
        let diff = core::array::from_fn(|i| {
            DelayLine::new(((DIFF_PRIMES[i] as f64 * scale * 2.0) as usize).max(32))
        });
        let lines = core::array::from_fn(|i| {
            DelayLine::new(((BASE_PRIMES[i] as f64 * scale * 2.0) as usize).max(128))
        });
        Self {
            decay_sec: 2.5,
            wet: 0.25,
            damp_hz: 6500.0,
            predelay_ms: 18.0,
            size: 1.0,
            width: 1.0,
            shimmer: 0.0,
            freeze: false,
            duck: 0.0,
            pre_l: DelayLine::new(max_pre),
            pre_r: DelayLine::new(max_pre),
            diff,
            lines,
            damp_state: [0.0; LINES],
            shimmer_phase: 0.0,
            duck_env: 0.0,
        }
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.decay_sec = clamp(value, 0.2, 20.0),
            1 => self.wet = clamp(value, 0.0, 1.0),
            2 => self.damp_hz = clamp(value, 600.0, 18000.0),
            3 => self.predelay_ms = clamp(value, 0.0, 150.0),
            4 => self.size = clamp(value, 0.3, 1.6),
            5 => self.width = clamp(value, 0.0, 1.0),
            6 => self.shimmer = clamp(value, 0.0, 1.0),
            7 => self.freeze = value >= 0.5,
            8 => self.duck = clamp(value, 0.0, 1.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.decay_sec,
            1 => self.wet,
            2 => self.damp_hz,
            3 => self.predelay_ms,
            4 => self.size,
            5 => self.width,
            6 => self.shimmer,
            7 => if self.freeze { 1.0 } else { 0.0 },
            8 => self.duck,
            _ => 0.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        if self.wet < 1e-4 {
            return;
        }
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let scale = (sr / 48000.0) * self.size;
        let pre_samps = ((self.predelay_ms * 0.001 * sr).round() as usize).max(1);
        let damp_c = (-2.0 * PI * self.damp_hz / sr).exp();
        let duck_att = (-1.0 / (0.005 * sr)).exp();
        let duck_rel = (-1.0 / (0.18 * sr)).exp();

        let mut delays = [0.0_f64; LINES];
        let mut fb_gains = [0.0_f64; LINES];
        for i in 0..LINES {
            let d = (BASE_PRIMES[i] as f64 * scale).max(16.0);
            delays[i] = d;
            fb_gains[i] = if self.freeze {
                0.9999
            } else {
                // RT60 formula: g = 10^(-3 * delay_sec / decay_sec)
                10.0_f64.powf(-3.0 * (d / sr) / self.decay_sec.max(0.15))
            };
        }

        let diff_lens: [usize; 4] = core::array::from_fn(|i| {
            ((DIFF_PRIMES[i] as f64 * (sr / 48000.0)).round() as usize).max(8)
        });

        let wet_mix = self.wet;
        let dry_mix = 1.0 - wet_mix * 0.5;
        let shimmer_inc = 1.0 / (0.065 * sr).max(64.0);

        for i in 0..n {
            let dry_l = l[i];
            let dry_r = r[i];

            self.pre_l.push(dry_l);
            self.pre_r.push(dry_r);
            let mut in_l = self.pre_l.read_int(pre_samps);
            let mut in_r = self.pre_r.read_int(pre_samps);

            if self.freeze {
                in_l = 0.0;
                in_r = 0.0;
            }

            // 4-stage Schroeder allpass input diffusion
            let mut mono_in = 0.5 * (in_l + in_r);
            let diff_in = 0.5 * (in_l - in_r);
            for (k, &dl) in diff_lens.iter().enumerate() {
                let d_out = self.diff[k].read_int(dl);
                let g = 0.55;
                let v = mono_in - g * d_out;
                self.diff[k].push(v);
                mono_in = d_out + g * v;
            }

            // Read 8 FDN lines + one-pole HF damping
            let mut x = [0.0_f64; LINES];
            let mut sum = 0.0;
            for k in 0..LINES {
                let raw = self.lines[k].read_frac(delays[k]);
                let damped = if self.freeze {
                    raw
                } else {
                    let s = flush_denormal((1.0 - damp_c) * raw + damp_c * self.damp_state[k]);
                    self.damp_state[k] = s;
                    s
                };
                x[k] = damped;
                sum += damped;
            }

            // Optional octave-up shimmer feedback tap (dual Hann-windowed 2x pitch shift)
            let mut shim_sig = 0.0;
            if self.shimmer > 1e-4 {
                self.shimmer_phase = (self.shimmer_phase + shimmer_inc) % 1.0;
                let p1 = self.shimmer_phase;
                let p2 = (p1 + 0.5) % 1.0;
                let w1 = 0.5 * (1.0 - (2.0 * PI * p1).cos());
                let w2 = 0.5 * (1.0 - (2.0 * PI * p2).cos());
                let span = (0.065 * sr).min(delays[0] * 0.8);
                let d1 = (1.0 - p1) * span + 8.0;
                let d2 = (1.0 - p2) * span + 8.0;
                shim_sig = (self.lines[0].read_frac(d1) * w1 + self.lines[0].read_frac(d2) * w2)
                    * self.shimmer
                    * 0.35;
            }

            // Exact energy-preserving Householder matrix: Hx = x - (2/N) * sum(x)
            let factor = 0.25 * sum;
            for k in 0..LINES {
                let inject = if k < 4 {
                    mono_in * 0.35 + diff_in * 0.15
                } else {
                    mono_in * 0.35 - diff_in * 0.15
                };
                let fb = (x[k] - factor) * fb_gains[k] + shim_sig;
                self.lines[k].push(fb + inject);
            }

            // Decorrelated stereo tap-out
            let mut wl = 0.35 * (x[0] - x[1] + x[2] - x[3] + x[4] + x[6]);
            let mut wr = 0.35 * (x[0] + x[1] - x[2] + x[3] - x[5] + x[7]);

            // Width control
            let m = 0.5 * (wl + wr);
            let s = 0.5 * (wl - wr) * self.width;
            wl = m + s;
            wr = m - s;

            // Optional input-keyed wet ducking
            if self.duck > 1e-4 {
                let p = dry_l.abs().max(dry_r.abs());
                let c = if p > self.duck_env { duck_att } else { duck_rel };
                self.duck_env = flush_denormal(p + c * (self.duck_env - p));
                let duck_gain = 1.0 / (1.0 + self.duck_env * self.duck * 10.0);
                wl *= duck_gain;
                wr *= duck_gain;
            }

            l[i] = flush_denormal(dry_l * dry_mix + wl * wet_mix);
            r[i] = flush_denormal(dry_r * dry_mix + wr * wet_mix);
        }
    }

    pub fn release(&mut self) {
        self.pre_l.release();
        self.pre_r.release();
        for d in &mut self.diff {
            d.release();
        }
        for line in &mut self.lines {
            line.release();
        }
        self.damp_state.fill(0.0);
    }
}
