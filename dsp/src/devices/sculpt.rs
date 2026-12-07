use crate::devices::Context;
use crate::math::{clamp, flush_denormal, DcBlocker, FilterKind, Svf};
use core::f64::consts::PI;

/// Real-time 64-bit WaveSculpt processor:
/// crest (transient punch), texture (presence/harmonic sheen), drive (4x ADAA2 saturation),
/// fadeIn / fadeOut, mix.
pub struct WaveSculpt {
    sr: f64,
    pub crest: f64,    // -1.0..1.0
    pub texture: f64,  // -1.0..1.0
    pub drive: f64,    // 0.0..1.0
    pub fade_in: f64,  // seconds
    pub fade_out: f64, // seconds
    pub mix: f64,      // 0.0..1.0
    pub duration_hint: f64,

    // Transient dual-envelope followers
    fast_env: f64,
    slow_env: f64,
    // Texture sheen shelf & presence exciter
    shelf_l: Svf,
    shelf_r: Svf,
    exc_l: Svf,
    exc_r: Svf,
    // ADAA1 state for 4x oversampled drive
    prev_l: f64,
    prev_r: f64,
    dc_l: DcBlocker,
    dc_r: DcBlocker,
}

#[inline(always)]
fn ln_cosh(x: f64) -> f64 {
    let a = x.abs();
    if a > 12.0 {
        a - core::f64::consts::LN_2
    } else {
        a.cosh().ln()
    }
}

#[inline(always)]
fn adaa_tanh(x: f64, x_prev: f64, k: f64) -> f64 {
    let dx = x - x_prev;
    if dx.abs() < 1e-6 {
        (0.5 * (x + x_prev) * k).tanh()
    } else {
        let f1_x = ln_cosh(k * x) / k;
        let f1_p = ln_cosh(k * x_prev) / k;
        (f1_x - f1_p) / dx
    }
}

impl WaveSculpt {
    pub fn new(sr: f64) -> Self {
        let mut s = Self {
            sr: sr.max(8000.0),
            crest: 0.0,
            texture: 0.0,
            drive: 0.0,
            fade_in: 0.0,
            fade_out: 0.0,
            mix: 1.0,
            duration_hint: 0.0,
            fast_env: 0.0,
            slow_env: 0.0,
            shelf_l: Svf::new(),
            shelf_r: Svf::new(),
            exc_l: Svf::new(),
            exc_r: Svf::new(),
            prev_l: 0.0,
            prev_r: 0.0,
            dc_l: DcBlocker::new(sr),
            dc_r: DcBlocker::new(sr),
        };
        s.update_filters();
        s
    }

    fn update_filters(&mut self) {
        let shelf_db = self.texture * 5.5;
        self.shelf_l
            .configure(FilterKind::HighShelf, 3200.0, 0.707, shelf_db, self.sr);
        self.shelf_r
            .configure(FilterKind::HighShelf, 3200.0, 0.707, shelf_db, self.sr);
        self.exc_l
            .configure(FilterKind::BandPass, 4500.0, 1.1, 0.0, self.sr);
        self.exc_r
            .configure(FilterKind::BandPass, 4500.0, 1.1, 0.0, self.sr);
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.crest = clamp(value, -1.0, 1.0),
            1 => {
                self.texture = clamp(value, -1.0, 1.0);
                self.update_filters();
            }
            2 => self.drive = clamp(value, 0.0, 1.0),
            3 => self.fade_in = clamp(value, 0.0, 60.0),
            4 => self.fade_out = clamp(value, 0.0, 60.0),
            5 => self.mix = clamp(value, 0.0, 1.0),
            6 => self.duration_hint = value.max(0.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.crest,
            1 => self.texture,
            2 => self.drive,
            3 => self.fade_in,
            4 => self.fade_out,
            5 => self.mix,
            6 => self.duration_hint,
            _ => 0.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        let identity = self.crest.abs() < 1e-4
            && self.texture.abs() < 1e-4
            && self.drive < 1e-4
            && self.fade_in < 1e-4
            && self.fade_out < 1e-4;
        if identity {
            return;
        }

        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let fast_att = (-1.0 / (0.0015 * sr)).exp();
        let fast_rel = (-1.0 / (0.025 * sr)).exp();
        let slow_att = (-1.0 / (0.022 * sr)).exp();
        let slow_rel = (-1.0 / (0.140 * sr)).exp();

        let drive_k = 1.0 + self.drive * 6.5;
        let drive_comp = 1.0 / (0.65 * drive_k).tanh().max(0.2);
        let mix = self.mix;
        let dry_mix = 1.0 - mix;

        for i in 0..n {
            let dry_l = l[i];
            let dry_r = r[i];
            let mut wl = dry_l;
            let mut wr = dry_r;

            // 1. Crest / transient shaper
            if self.crest.abs() > 1e-4 {
                let peak = dry_l.abs().max(dry_r.abs());
                let c_fast = if peak > self.fast_env { fast_att } else { fast_rel };
                let c_slow = if peak > self.slow_env { slow_att } else { slow_rel };
                self.fast_env = flush_denormal(peak + c_fast * (self.fast_env - peak));
                self.slow_env = flush_denormal(peak + c_slow * (self.slow_env - peak));
                let diff = (self.fast_env - self.slow_env) / (self.slow_env + 0.02);
                let transient_gain = if self.crest > 0.0 {
                    1.0 + clamp(diff, 0.0, 2.5) * self.crest * 0.85
                } else {
                    1.0 / (1.0 + clamp(diff, 0.0, 2.5) * (-self.crest) * 0.9)
                };
                wl *= transient_gain;
                wr *= transient_gain;
            }

            // 2. Texture harmonic sheen
            if self.texture.abs() > 1e-4 {
                let hl = self.exc_l.process(wl);
                let hr = self.exc_r.process(wr);
                wl = self.shelf_l.process(wl);
                wr = self.shelf_r.process(wr);
                if self.texture > 0.0 {
                    let amt = self.texture * 0.22;
                    wl += (hl * 2.4).tanh() * amt;
                    wr += (hr * 2.4).tanh() * amt;
                }
            }

            // 3. 4x oversampled ADAA drive
            if self.drive > 1e-4 {
                let mut acc_l = 0.0;
                let mut acc_r = 0.0;
                for os in 1..=4 {
                    let t = os as f64 * 0.25;
                    let xl = self.prev_l + (wl - self.prev_l) * t;
                    let xr = self.prev_r + (wr - self.prev_r) * t;
                    let pl = self.prev_l + (wl - self.prev_l) * (t - 0.25);
                    let pr = self.prev_r + (wr - self.prev_r) * (t - 0.25);
                    acc_l += adaa_tanh(xl + 0.03 * self.drive, pl + 0.03 * self.drive, drive_k);
                    acc_r += adaa_tanh(xr + 0.03 * self.drive, pr + 0.03 * self.drive, drive_k);
                }
                self.prev_l = wl;
                self.prev_r = wr;
                wl = self.dc_l.process(acc_l * 0.25 * drive_comp);
                wr = self.dc_r.process(acc_r * 0.25 * drive_comp);
            } else {
                self.prev_l = wl;
                self.prev_r = wr;
            }

            // 4. Optional track fade-in / fade-out envelope
            let mut fade = 1.0;
            let t_sec = ctx.playhead_sec + (i as f64) / sr;
            if self.fade_in > 1e-4 && t_sec < self.fade_in {
                let p = clamp(t_sec / self.fade_in, 0.0, 1.0);
                let s = (p * PI * 0.5).sin();
                fade *= s * s;
            }
            if self.fade_out > 1e-4 && self.duration_hint > self.fade_out {
                let rem = self.duration_hint - t_sec;
                if rem < self.fade_out {
                    let p = clamp(rem / self.fade_out, 0.0, 1.0);
                    let s = (p * PI * 0.5).sin();
                    fade *= s * s;
                }
            }

            l[i] = flush_denormal((dry_l * dry_mix + wl * mix) * fade);
            r[i] = flush_denormal((dry_r * dry_mix + wr * mix) * fade);
        }
    }
}
