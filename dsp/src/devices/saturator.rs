use crate::devices::Context;
use crate::math::{clamp, db_to_lin, flush_denormal, DcBlocker, FilterKind, Svf};

/// 4x Oversampled ADAA Saturator supporting SoftTube, Tape, HardClip, SineFold, BitCrush, and WdfDiode.
pub struct Saturator {
    sr: f64,
    pub drive: f64,     // 0.0..1.0
    pub wet: f64,       // 0.0..1.0
    pub mode: u32,      // 0=SoftTube, 1=Tape, 2=HardClip, 3=SineFold, 4=BitCrush, 5=WdfDiode
    pub bias: f64,      // -0.5..0.5
    pub tone_hz: f64,   // 800..20000 Hz
    pub output_db: f64, // -18..+12 dB

    prev_l: f64,
    prev_r: f64,
    dc_l: DcBlocker,
    dc_r: DcBlocker,
    tone_l: Svf,
    tone_r: Svf,
    crush_phase: f64,
    crush_hold_l: f64,
    crush_hold_r: f64,
}

#[inline(always)]
fn f1_tanh(x: f64) -> f64 {
    let a = x.abs();
    if a > 12.0 {
        a - core::f64::consts::LN_2
    } else {
        a.cosh().ln()
    }
}

#[inline(always)]
fn f1_hard(x: f64) -> f64 {
    if x.abs() <= 1.0 {
        0.5 * x * x
    } else {
        x.abs() - 0.5
    }
}

#[inline(always)]
fn shape_adaa(x: f64, xp: f64, mode: u32) -> f64 {
    let dx = x - xp;
    let mid = 0.5 * (x + xp);
    match mode {
        0 => {
            // SoftTube (tanh)
            if dx.abs() < 1e-6 {
                mid.tanh()
            } else {
                (f1_tanh(x) - f1_tanh(xp)) / dx
            }
        }
        1 => {
            // Tape soft knee (algebraic x / sqrt(1 + x^2), exact antiderivative sqrt(1 + x^2))
            if dx.abs() < 1e-6 {
                mid / (1.0 + mid * mid).sqrt()
            } else {
                ((1.0 + x * x).sqrt() - (1.0 + xp * xp).sqrt()) / dx
            }
        }
        2 => {
            // HardClip
            if dx.abs() < 1e-6 {
                clamp(mid, -1.0, 1.0)
            } else {
                (f1_hard(x) - f1_hard(xp)) / dx
            }
        }
        3 => {
            // SineFold (exact antiderivative -cos(x))
            if dx.abs() < 1e-6 {
                mid.sin()
            } else {
                (xp.cos() - x.cos()) / dx
            }
        }
        _ => {
            // WDF asymmetric diode clipper
            let fx = |u: f64| {
                let s = u + 0.18 * u * u;
                s / (1.0 + s.abs() * 0.9)
            };
            0.5 * (fx(x) + fx(mid))
        }
    }
}

impl Saturator {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let mut sat = Self {
            sr: s,
            drive: 0.35,
            wet: 0.5,
            mode: 1, // Tape default
            bias: 0.06,
            tone_hz: 14000.0,
            output_db: 0.0,
            prev_l: 0.0,
            prev_r: 0.0,
            dc_l: DcBlocker::new(s),
            dc_r: DcBlocker::new(s),
            tone_l: Svf::new(),
            tone_r: Svf::new(),
            crush_phase: 0.0,
            crush_hold_l: 0.0,
            crush_hold_r: 0.0,
        };
        sat.update_tone();
        sat
    }

    fn update_tone(&mut self) {
        self.tone_l
            .configure(FilterKind::LowPass, self.tone_hz, 0.707, 0.0, self.sr);
        self.tone_r
            .configure(FilterKind::LowPass, self.tone_hz, 0.707, 0.0, self.sr);
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.drive = clamp(value, 0.0, 1.0),
            1 => self.wet = clamp(value, 0.0, 1.0),
            2 => self.mode = value.round().clamp(0.0, 5.0) as u32,
            3 => self.bias = clamp(value, -0.5, 0.5),
            4 => {
                self.tone_hz = clamp(value, 800.0, 20000.0);
                self.update_tone();
            }
            5 => self.output_db = clamp(value, -18.0, 12.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.drive,
            1 => self.wet,
            2 => self.mode as f64,
            3 => self.bias,
            4 => self.tone_hz,
            5 => self.output_db,
            _ => 0.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, _ctx: &Context<'_>) {
        if self.wet < 1e-4 {
            return;
        }
        let n = frames.min(l.len()).min(r.len());
        let pre_gain = 1.0 + self.drive * 14.0;
        let out_gain = db_to_lin(self.output_db) / (1.0 + self.drive * 0.65);
        let wet = self.wet;
        let dry = 1.0 - wet;

        if self.mode == 4 {
            // BitCrush + sample-rate decimation
            let bits = 16.0 - self.drive * 12.5;
            let levels = 2.0_f64.powf(bits.max(2.0));
            let step_rate = 1.0 / (1.0 + self.drive * 18.0);
            for i in 0..n {
                self.crush_phase += step_rate;
                if self.crush_phase >= 1.0 {
                    self.crush_phase -= 1.0;
                    self.crush_hold_l = (l[i] * levels).round() / levels;
                    self.crush_hold_r = (r[i] * levels).round() / levels;
                }
                let wl = self.tone_l.process(self.crush_hold_l) * out_gain;
                let wr = self.tone_r.process(self.crush_hold_r) * out_gain;
                l[i] = flush_denormal(l[i] * dry + wl * wet);
                r[i] = flush_denormal(r[i] * dry + wr * wet);
            }
            return;
        }

        for i in 0..n {
            let dry_l = l[i];
            let dry_r = r[i];
            let cur_l = dry_l * pre_gain + self.bias;
            let cur_r = dry_r * pre_gain + self.bias;

            let mut acc_l = 0.0;
            let mut acc_r = 0.0;
            for os in 1..=4 {
                let t1 = os as f64 * 0.25;
                let t0 = t1 - 0.25;
                let x1_l = self.prev_l + (cur_l - self.prev_l) * t1;
                let x0_l = self.prev_l + (cur_l - self.prev_l) * t0;
                let x1_r = self.prev_r + (cur_r - self.prev_r) * t1;
                let x0_r = self.prev_r + (cur_r - self.prev_r) * t0;
                acc_l += shape_adaa(x1_l, x0_l, self.mode);
                acc_r += shape_adaa(x1_r, x0_r, self.mode);
            }
            self.prev_l = cur_l;
            self.prev_r = cur_r;

            let wl = self.tone_l.process(self.dc_l.process(acc_l * 0.25)) * out_gain;
            let wr = self.tone_r.process(self.dc_r.process(acc_r * 0.25)) * out_gain;
            l[i] = flush_denormal(dry_l * dry + wl * wet);
            r[i] = flush_denormal(dry_r * dry + wr * wet);
        }
    }
}
