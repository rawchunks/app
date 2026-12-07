use crate::devices::Context;
use crate::math::{clamp, flush_denormal, FilterKind, Svf};

/// Standalone 64-bit ZDF-SVF Filter (Lowpass / Highpass / Bandpass / Notch) with subtle analog drive.
pub struct Filter {
    sr: f64,
    pub cutoff: f64,
    pub resonance: f64,
    pub mode: u32, // 0=LP, 1=HP, 2=BP, 3=Notch
    pub drive: f64,
    pub wet: f64,
    svf_l: Svf,
    svf_r: Svf,
}

impl Filter {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let mut f = Self {
            sr: s,
            cutoff: 8000.0,
            resonance: 1.0,
            mode: 0,
            drive: 0.0,
            wet: 1.0,
            svf_l: Svf::new(),
            svf_r: Svf::new(),
        };
        f.reconfigure();
        f
    }

    fn reconfigure(&mut self) {
        let kind = match self.mode {
            1 => FilterKind::HighPass,
            2 => FilterKind::BandPass,
            3 => FilterKind::Notch,
            _ => FilterKind::LowPass,
        };
        self.svf_l.configure(kind, self.cutoff, self.resonance, 0.0, self.sr);
        self.svf_r.configure(kind, self.cutoff, self.resonance, 0.0, self.sr);
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => {
                self.cutoff = clamp(value, 20.0, 20000.0);
                self.reconfigure();
            }
            1 => {
                self.resonance = clamp(value, 0.5, 16.0);
                self.reconfigure();
            }
            2 => {
                self.mode = value.round().clamp(0.0, 3.0) as u32;
                self.reconfigure();
            }
            3 => self.drive = clamp(value, 0.0, 1.0),
            4 => self.wet = clamp(value, 0.0, 1.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.cutoff,
            1 => self.resonance,
            2 => self.mode as f64,
            3 => self.drive,
            4 => self.wet,
            _ => 0.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, _ctx: &Context<'_>) {
        if self.wet < 1e-4 {
            return;
        }
        let n = frames.min(l.len()).min(r.len());
        let wet = self.wet;
        let dry = 1.0 - wet;
        let k = 1.0 + self.drive * 3.0;
        let inv_k = 1.0 / k.tanh();

        for i in 0..n {
            let dl = l[i];
            let dr = r[i];
            let mut wl = self.svf_l.process(dl);
            let mut wr = self.svf_r.process(dr);
            if self.drive > 1e-4 {
                wl = (wl * k).tanh() * inv_k;
                wr = (wr * k).tanh() * inv_k;
            }
            l[i] = flush_denormal(dl * dry + wl * wet);
            r[i] = flush_denormal(dr * dry + wr * wet);
        }
    }
}
