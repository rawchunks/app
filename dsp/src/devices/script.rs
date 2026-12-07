use crate::devices::Context;
use crate::math::{clamp, db_to_lin, flush_denormal, DelayLine, FilterKind, Svf};

/// Script / WebCLAP / FAUST / Cmajor DSP Slot:
/// Executes programmable filter + waveshaper + comb/allpass DSP parameters inside the 64-bit
/// Rust graph (wrapped by mandatory NaN/DC/+18dBFS watchdog in `Slot::process`),
/// AND participates in exact PDC when `latency_samples` is configured for an external WebCLAP/FAUST bridge.
pub struct Script {
    sr: f64,
    pub drive: f64,
    pub freq_hz: f64,
    pub q: f64,
    pub delay_ms: f64,
    pub feedback: f64,
    pub mix: f64,
    pub output_db: f64,
    pub latency: usize,
    pub filter_kind: u32, // 0=Bell, 1=LowShelf, 2=HighShelf, 3=HP, 4=LP, 5=Notch, 6=BP
    pub filter_gain_db: f64,

    svf_l: Svf,
    svf_r: Svf,
    comb_l: DelayLine,
    comb_r: DelayLine,
}

impl Script {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let max_comb = ((s * 0.15) as usize).max(256);
        let mut sc = Self {
            sr: s,
            drive: 0.0,
            freq_hz: 1200.0,
            q: 0.9,
            delay_ms: 0.0,
            feedback: 0.0,
            mix: 1.0,
            output_db: 0.0,
            latency: 0,
            filter_kind: 4, // LP
            filter_gain_db: 0.0,
            svf_l: Svf::new(),
            svf_r: Svf::new(),
            comb_l: DelayLine::new(max_comb),
            comb_r: DelayLine::new(max_comb),
        };
        sc.reconfigure();
        sc
    }

    fn reconfigure(&mut self) {
        let kind = FilterKind::from_u32(self.filter_kind);
        self.svf_l
            .configure(kind, self.freq_hz, self.q, self.filter_gain_db, self.sr);
        self.svf_r
            .configure(kind, self.freq_hz, self.q, self.filter_gain_db, self.sr);
    }

    pub fn latency_samples(&self) -> usize {
        self.latency
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.drive = clamp(value, 0.0, 1.0),
            1 => {
                self.freq_hz = clamp(value, 20.0, 20000.0);
                self.reconfigure();
            }
            2 => {
                self.q = clamp(value, 0.1, 18.0);
                self.reconfigure();
            }
            3 => self.delay_ms = clamp(value, 0.0, 120.0),
            4 => self.feedback = clamp(value, -0.92, 0.92),
            5 => self.mix = clamp(value, 0.0, 1.0),
            6 => self.output_db = clamp(value, -24.0, 18.0),
            7 => self.latency = value.round().clamp(0.0, 4096.0) as usize,
            8 => {
                self.filter_kind = value.round().clamp(0.0, 6.0) as u32;
                self.reconfigure();
            }
            9 => {
                self.filter_gain_db = clamp(value, -18.0, 18.0);
                self.reconfigure();
            }
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.drive,
            1 => self.freq_hz,
            2 => self.q,
            3 => self.delay_ms,
            4 => self.feedback,
            5 => self.mix,
            6 => self.output_db,
            7 => self.latency as f64,
            8 => self.filter_kind as f64,
            9 => self.filter_gain_db,
            _ => 0.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let out_g = db_to_lin(self.output_db);
        let wet = self.mix;
        let dry = 1.0 - wet;
        let k = 1.0 + self.drive * 8.0;
        let inv_k = 1.0 / k.tanh();
        let use_comb = self.delay_ms > 0.2 && self.feedback.abs() > 1e-4;
        let comb_d = (self.delay_ms * 0.001 * sr).max(2.0);
        let use_flt = !(self.filter_kind == 4 && self.freq_hz >= 19500.0)
            && !(self.filter_kind <= 2 && self.filter_gain_db.abs() < 0.01);

        for i in 0..n {
            let dl = l[i];
            let dr = r[i];
            let mut wl = dl;
            let mut wr = dr;

            if self.drive > 1e-4 {
                wl = (wl * k).tanh() * inv_k;
                wr = (wr * k).tanh() * inv_k;
            }
            if use_flt {
                wl = self.svf_l.process(wl);
                wr = self.svf_r.process(wr);
            }
            if use_comb {
                let cl = self.comb_l.read_frac(comb_d);
                let cr = self.comb_r.read_frac(comb_d);
                self.comb_l.push(wl + cl * self.feedback);
                self.comb_r.push(wr + cr * self.feedback);
                wl = 0.7 * wl + 0.5 * cl;
                wr = 0.7 * wr + 0.5 * cr;
            }
            wl *= out_g;
            wr *= out_g;

            l[i] = flush_denormal(dl * dry + wl * wet);
            r[i] = flush_denormal(dr * dry + wr * wet);
        }
    }

    pub fn release(&mut self) {
        self.comb_l.release();
        self.comb_r.release();
    }
}
