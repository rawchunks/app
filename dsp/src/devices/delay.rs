use crate::devices::Context;
use crate::math::{clamp, division_to_sec, flush_denormal, DelayLine, FilterKind, Svf, TWO_PI};

/// Stereo / Ping-Pong / Tape / BBD Tempo-Synced Delay with Hermite fractional interpolation,
/// feedback HPF/LPF, stereo spread, and input-keyed wet ducking.
pub struct Delay {
    sr: f64,
    pub time_sec: f64,
    pub feedback: f64,
    pub wet: f64,
    pub sync: bool,
    pub division: usize,
    pub mode: u32, // 0=Stereo, 1=PingPong, 2=Tape, 3=BBD
    pub hpf_hz: f64,
    pub lpf_hz: f64,
    pub spread: f64,
    pub duck: f64,

    line_l: DelayLine,
    line_r: DelayLine,
    hpf_l: Svf,
    hpf_r: Svf,
    lpf_l: Svf,
    lpf_r: Svf,
    smooth_samps_l: f64,
    smooth_samps_r: f64,
    lfo_phase: f64,
    duck_env: f64,
}

impl Delay {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let max_samps = ((s * 4.5) as usize).max(4096);
        let mut d = Self {
            sr: s,
            time_sec: 0.35,
            feedback: 0.4,
            wet: 0.25,
            sync: false,
            division: 6, // 1/8 note
            mode: 0,
            hpf_hz: 120.0,
            lpf_hz: 8000.0,
            spread: 0.15,
            duck: 0.0,
            line_l: DelayLine::new(max_samps),
            line_r: DelayLine::new(max_samps),
            hpf_l: Svf::new(),
            hpf_r: Svf::new(),
            lpf_l: Svf::new(),
            lpf_r: Svf::new(),
            smooth_samps_l: 0.35 * s,
            smooth_samps_r: 0.35 * s,
            lfo_phase: 0.0,
            duck_env: 0.0,
        };
        d.update_filters();
        d
    }

    fn update_filters(&mut self) {
        self.hpf_l
            .configure(FilterKind::HighPass, self.hpf_hz, 0.707, 0.0, self.sr);
        self.hpf_r
            .configure(FilterKind::HighPass, self.hpf_hz, 0.707, 0.0, self.sr);
        let eff_lpf = if self.mode == 3 {
            self.lpf_hz.min(4200.0)
        } else {
            self.lpf_hz
        };
        self.lpf_l
            .configure(FilterKind::LowPass, eff_lpf, 0.707, 0.0, self.sr);
        self.lpf_r
            .configure(FilterKind::LowPass, eff_lpf, 0.707, 0.0, self.sr);
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.time_sec = clamp(value, 0.005, 4.0),
            1 => self.feedback = clamp(value, 0.0, 0.95),
            2 => self.wet = clamp(value, 0.0, 1.0),
            3 => self.sync = value >= 0.5,
            4 => self.division = value.round().clamp(0.0, 15.0) as usize,
            5 => {
                self.mode = value.round().clamp(0.0, 3.0) as u32;
                self.update_filters();
            }
            6 => {
                self.hpf_hz = clamp(value, 20.0, 2500.0);
                self.update_filters();
            }
            7 => {
                self.lpf_hz = clamp(value, 600.0, 20000.0);
                self.update_filters();
            }
            8 => self.spread = clamp(value, 0.0, 1.0),
            9 => self.duck = clamp(value, 0.0, 1.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.time_sec,
            1 => self.feedback,
            2 => self.wet,
            3 => if self.sync { 1.0 } else { 0.0 },
            4 => self.division as f64,
            5 => self.mode as f64,
            6 => self.hpf_hz,
            7 => self.lpf_hz,
            8 => self.spread,
            9 => self.duck,
            _ => 0.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        if self.wet < 1e-4 {
            return;
        }
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let base_sec = if self.sync {
            clamp(division_to_sec(self.division, ctx.bpm), 0.01, 4.0)
        } else {
            self.time_sec
        };

        let target_l = base_sec * sr;
        let spread_ratio = if self.mode == 1 {
            1.0
        } else {
            1.0 + self.spread * 0.14
        };
        let target_r = clamp(base_sec * spread_ratio, 0.005, 4.0) * sr;

        let slew = 1.0 - (-1.0 / (0.025 * sr)).exp();
        let lfo_inc = TWO_PI * (if self.mode == 2 { 0.55 } else { 1.8 }) / sr;
        let duck_att = (-1.0 / (0.005 * sr)).exp();
        let duck_rel = (-1.0 / (0.16 * sr)).exp();
        let wet_mix = self.wet;
        let dry_mix = 1.0 - wet_mix * 0.45;

        for i in 0..n {
            let dry_l = l[i];
            let dry_r = r[i];

            self.smooth_samps_l += (target_l - self.smooth_samps_l) * slew;
            self.smooth_samps_r += (target_r - self.smooth_samps_r) * slew;

            let mod_samps = if self.mode == 2 || self.mode == 3 {
                self.lfo_phase = (self.lfo_phase + lfo_inc) % TWO_PI;
                self.lfo_phase.sin() * (if self.mode == 2 { 0.0018 } else { 0.0007 }) * sr
            } else {
                0.0
            };

            let tap_l = self.line_l.read_frac((self.smooth_samps_l + mod_samps).max(4.0));
            let tap_r = self.line_r.read_frac((self.smooth_samps_r - mod_samps).max(4.0));

            let mut fb_l = self.lpf_l.process(self.hpf_l.process(tap_l));
            let mut fb_r = self.lpf_r.process(self.hpf_r.process(tap_r));

            if self.mode == 2 {
                // Warm tape saturation in feedback loop
                fb_l = (fb_l * 1.25).tanh() * 0.85;
                fb_r = (fb_r * 1.25).tanh() * 0.85;
            } else if self.mode == 3 {
                // BBD compander soft warmth
                fb_l = (fb_l * 1.15).tanh() * 0.9;
                fb_r = (fb_r * 1.15).tanh() * 0.9;
            }

            if self.mode == 1 {
                // Ping-Pong cross feedback
                let mono = 0.5 * (dry_l + dry_r);
                self.line_l.push(mono + fb_r * self.feedback);
                self.line_r.push(fb_l * self.feedback);
            } else {
                self.line_l.push(dry_l + fb_l * self.feedback);
                self.line_r.push(dry_r + fb_r * self.feedback);
            }

            let mut wl = tap_l;
            let mut wr = tap_r;
            if self.duck > 1e-4 {
                let p = dry_l.abs().max(dry_r.abs());
                let c = if p > self.duck_env { duck_att } else { duck_rel };
                self.duck_env = flush_denormal(p + c * (self.duck_env - p));
                let dg = 1.0 / (1.0 + self.duck_env * self.duck * 10.0);
                wl *= dg;
                wr *= dg;
            }

            l[i] = flush_denormal(dry_l * dry_mix + wl * wet_mix);
            r[i] = flush_denormal(dry_r * dry_mix + wr * wet_mix);
        }
    }

    pub fn release(&mut self) {
        self.line_l.release();
        self.line_r.release();
    }
}
