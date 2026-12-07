use crate::devices::Context;
use crate::math::{clamp, db_to_lin, dot_f64, flush_denormal, lin_to_db, FilterKind, Svf};
use core::f64::consts::PI;

pub const BAND_COUNT: usize = 8;
pub const MAX_FIR_TAPS: usize = 513;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChannelMode {
    Stereo = 0,
    Mid = 1,
    Side = 2,
    Left = 3,
    Right = 4,
}

impl ChannelMode {
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Mid,
            2 => Self::Side,
            3 => Self::Left,
            4 => Self::Right,
            _ => Self::Stereo,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Band {
    pub enabled: bool,
    pub freq: f64,
    pub gain_db: f64,
    pub q: f64,
    pub kind: FilterKind,
    pub mode: ChannelMode,
    pub dyn_range_db: f64,
    pub dyn_threshold_db: f64,
    pub dyn_use_sidechain: bool,

    svf_a: Svf,
    svf_b: Svf,
    det_svf: Svf,
    det_env: f64,
    cur_dyn_gain: f64,
}

impl Band {
    fn new(enabled: bool, freq: f64, q: f64, kind: FilterKind, sr: f64) -> Self {
        let mut b = Self {
            enabled,
            freq,
            gain_db: 0.0,
            q,
            kind,
            mode: ChannelMode::Stereo,
            dyn_range_db: 0.0,
            dyn_threshold_db: -24.0,
            dyn_use_sidechain: false,
            svf_a: Svf::new(),
            svf_b: Svf::new(),
            det_svf: Svf::new(),
            det_env: 0.0,
            cur_dyn_gain: 0.0,
        };
        b.reconfigure(sr);
        b
    }

    fn reconfigure(&mut self, sr: f64) {
        let total_gain = clamp(self.gain_db + self.cur_dyn_gain, -24.0, 24.0);
        self.svf_a.configure(self.kind, self.freq, self.q, total_gain, sr);
        self.svf_b.configure(self.kind, self.freq, self.q, total_gain, sr);
        self.det_svf
            .configure(FilterKind::BandPass, self.freq, self.q.clamp(0.5, 6.0), 0.0, sr);
    }

    fn is_active_filter(&self) -> bool {
        if !self.enabled {
            return false;
        }
        match self.kind {
            FilterKind::HighPass | FilterKind::LowPass | FilterKind::Notch | FilterKind::BandPass => true,
            _ => self.gain_db.abs() > 0.005 || self.dyn_range_db.abs() > 0.005,
        }
    }
}

/// 8-Band Dynamic Parametric M/S EQ with 4-Band Master EQ mode (SUB 60Hz, LOW 200Hz, PRES 2.5kHz, AIR 10kHz)
/// and switchable Linear-Phase symmetric Type-I FIR mode with exact integer PDC.
pub struct Eq {
    sr: f64,
    pub linear_phase: bool,
    pub master_mode: bool,
    pub fir_taps: usize, // odd 129..513; default 231 -> PDC = 115 samples (~2.40ms @ 48kHz)
    pub output_gain_db: f64,
    pub bands: [Band; BAND_COUNT],

    fir_dirty: bool,
    fir_kernel: [f64; MAX_FIR_TAPS],
    // Double-length circular history for contiguous SIMD dot-product without modulo inside loop
    hist_l: [f64; MAX_FIR_TAPS * 2],
    hist_r: [f64; MAX_FIR_TAPS * 2],
    hist_pos: usize,
}

impl Eq {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let bands = [
            Band::new(true, 60.0, 0.707, FilterKind::LowShelf, s),      // 0: SUB 60Hz
            Band::new(true, 200.0, 1.0, FilterKind::Bell, s),           // 1: LOW 200Hz
            Band::new(true, 2500.0, 1.0, FilterKind::Bell, s),          // 2: PRES 2.5kHz
            Band::new(true, 10000.0, 0.707, FilterKind::HighShelf, s),  // 3: AIR 10kHz
            Band::new(false, 95.0, 0.707, FilterKind::HighPass, s),     // 4: HPF
            Band::new(false, 500.0, 1.2, FilterKind::Bell, s),          // 5: LO-MID
            Band::new(false, 5000.0, 1.2, FilterKind::Bell, s),         // 6: HI-MID
            Band::new(false, 16000.0, 0.707, FilterKind::LowPass, s),   // 7: LPF
        ];
        let mut eq = Self {
            sr: s,
            linear_phase: false,
            master_mode: false,
            fir_taps: 231, // half = 115 samples = 2.396ms @ 48kHz
            output_gain_db: 0.0,
            bands,
            fir_dirty: true,
            fir_kernel: [0.0; MAX_FIR_TAPS],
            hist_l: [0.0; MAX_FIR_TAPS * 2],
            hist_r: [0.0; MAX_FIR_TAPS * 2],
            hist_pos: 0,
        };
        eq.rebuild_fir();
        eq
    }

    pub fn latency_samples(&self) -> usize {
        if self.linear_phase {
            (self.fir_taps - 1) / 2
        } else {
            0
        }
    }

    fn active_band_limit(&self) -> usize {
        if self.master_mode {
            4
        } else {
            BAND_COUNT
        }
    }

    /// Exact combined magnitude response in linear amplitude at `eval_hz`.
    pub fn magnitude_lin(&self, eval_hz: f64) -> f64 {
        let mut mag = 1.0;
        let lim = self.active_band_limit();
        for b in &self.bands[..lim] {
            if !b.is_active_filter() {
                continue;
            }
            let total_gain = clamp(b.gain_db + b.cur_dyn_gain, -24.0, 24.0);
            mag *= Svf::magnitude_at(b.kind, b.freq, b.q, total_gain, self.sr, eval_hz);
        }
        mag * db_to_lin(self.output_gain_db)
    }

    pub fn magnitude_db(&self, eval_hz: f64) -> f64 {
        lin_to_db(self.magnitude_lin(eval_hz))
    }

    /// Build symmetric Type-I linear-phase FIR via frequency sampling + Hann window.
    /// When all active bands are flat (0 dB), produces an exact unit Kronecker delta at `half`.
    fn rebuild_fir(&mut self) {
        let taps = (self.fir_taps | 1).clamp(65, MAX_FIR_TAPS);
        self.fir_taps = taps;
        let half = (taps - 1) / 2;
        self.fir_kernel[..taps].fill(0.0);

        // Check if completely flat -> exact unit impulse at `half` (zero ripple, exact PDC null!)
        let lim = self.active_band_limit();
        let any_active = self.bands[..lim].iter().any(|b| b.is_active_filter());
        let out_gain = db_to_lin(self.output_gain_db);
        if !any_active {
            self.fir_kernel[half] = out_gain;
            self.fir_dirty = false;
            return;
        }

        const GRID: usize = 256;
        let mut mags = [1.0_f64; GRID + 1];
        let nyq = self.sr * 0.5;
        for (k, m) in mags.iter_mut().enumerate() {
            let f = (k as f64 / GRID as f64) * nyq;
            *m = self.magnitude_lin(f.max(5.0));
        }

        // Real symmetric inverse DFT + Blackman window
        let inv_n = 1.0 / (2.0 * GRID as f64);
        let denom = (taps - 1) as f64;
        for n in 0..taps {
            let m = n as f64 - half as f64;
            let mut sum = mags[0] + mags[GRID] * if ((n as isize - half as isize) & 1) == 0 { 1.0 } else { -1.0 };
            for (k, &mag) in mags.iter().enumerate().take(GRID).skip(1) {
                sum += 2.0 * mag * (PI * (k as f64) * m / (GRID as f64)).cos();
            }
            let h = sum * inv_n;
            // Exact Blackman window (centered at half)
            let w_phase = 2.0 * PI * (n as f64) / denom;
            let win = 0.42 - 0.5 * w_phase.cos() + 0.08 * (2.0 * w_phase).cos();
            self.fir_kernel[n] = h * win;
        }
        self.fir_dirty = false;
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => {
                let lp = value >= 0.5;
                if lp != self.linear_phase {
                    self.linear_phase = lp;
                    self.hist_l.fill(0.0);
                    self.hist_r.fill(0.0);
                    self.hist_pos = 0;
                    self.fir_dirty = true;
                }
            }
            1 => {
                self.master_mode = value >= 0.5;
                self.fir_dirty = true;
            }
            2 => {
                let taps = ((value.round() as usize) | 1).clamp(65, MAX_FIR_TAPS);
                if taps != self.fir_taps {
                    self.fir_taps = taps;
                    self.hist_l.fill(0.0);
                    self.hist_r.fill(0.0);
                    self.hist_pos = 0;
                    self.fir_dirty = true;
                }
            }
            3 => {
                self.output_gain_db = clamp(value, -18.0, 18.0);
                self.fir_dirty = true;
            }
            p if p >= 10 => {
                let rel = p - 10;
                let idx = (rel / 10) as usize;
                let field = rel % 10;
                if idx < BAND_COUNT {
                    let b = &mut self.bands[idx];
                    match field {
                        0 => b.enabled = value >= 0.5,
                        1 => b.freq = clamp(value, 20.0, 20000.0),
                        2 => b.gain_db = clamp(value, -18.0, 18.0),
                        3 => b.q = clamp(value, 0.1, 18.0),
                        4 => b.kind = FilterKind::from_u32(value.round().max(0.0) as u32),
                        5 => b.mode = ChannelMode::from_u32(value.round().max(0.0) as u32),
                        6 => b.dyn_range_db = clamp(value, -18.0, 18.0),
                        7 => b.dyn_threshold_db = clamp(value, -60.0, 0.0),
                        8 => b.dyn_use_sidechain = value >= 0.5,
                        _ => {}
                    }
                    b.reconfigure(self.sr);
                    self.fir_dirty = true;
                }
            }
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => if self.linear_phase { 1.0 } else { 0.0 },
            1 => if self.master_mode { 1.0 } else { 0.0 },
            2 => self.fir_taps as f64,
            3 => self.output_gain_db,
            p if p >= 10 => {
                let rel = p - 10;
                let idx = (rel / 10) as usize;
                let field = rel % 10;
                if idx < BAND_COUNT {
                    let b = &self.bands[idx];
                    match field {
                        0 => if b.enabled { 1.0 } else { 0.0 },
                        1 => b.freq,
                        2 => b.gain_db,
                        3 => b.q,
                        4 => b.kind as u32 as f64,
                        5 => b.mode as u32 as f64,
                        6 => b.dyn_range_db,
                        7 => b.dyn_threshold_db,
                        8 => if b.dyn_use_sidechain { 1.0 } else { 0.0 },
                        _ => 0.0,
                    }
                } else {
                    0.0
                }
            }
            _ => 0.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        let n = frames.min(l.len()).min(r.len());
        if self.linear_phase {
            if self.fir_dirty {
                self.rebuild_fir();
            }
            let taps = self.fir_taps;
            let kernel = &self.fir_kernel[..taps];
            for i in 0..n {
                // Reverse-order write into doubled ring so `&hist[pos..pos+taps]` is contiguous for SIMD dot!
                self.hist_pos = if self.hist_pos == 0 {
                    taps - 1
                } else {
                    self.hist_pos - 1
                };
                let p = self.hist_pos;
                let xl = flush_denormal(l[i]);
                let xr = flush_denormal(r[i]);
                self.hist_l[p] = xl;
                self.hist_l[p + taps] = xl;
                self.hist_r[p] = xr;
                self.hist_r[p + taps] = xr;

                l[i] = flush_denormal(dot_f64(&self.hist_l[p..p + taps], kernel));
                r[i] = flush_denormal(dot_f64(&self.hist_r[p..p + taps], kernel));
            }
            return;
        }

        // Minimum-phase 64-bit ZDF-SVF cascade with per-band Dynamic EQ + M/S support
        let lim = self.active_band_limit();
        let sr = ctx.sr.max(8000.0);
        let det_att = (-1.0 / (0.008 * sr)).exp();
        let det_rel = (-1.0 / (0.090 * sr)).exp();

        for b_idx in 0..lim {
            if !self.bands[b_idx].is_active_filter() {
                continue;
            }
            let b = &mut self.bands[b_idx];
            let has_dyn = b.dyn_range_db.abs() > 0.01;
            let sc_pair = if has_dyn && b.dyn_use_sidechain {
                ctx.sc_l.zip(ctx.sc_r)
            } else {
                None
            };

            for i in 0..n {
                if has_dyn {
                    let key_mono = if let Some((sl, sr_buf)) = sc_pair {
                        0.5 * (sl.get(i).copied().unwrap_or(0.0) + sr_buf.get(i).copied().unwrap_or(0.0))
                    } else {
                        0.5 * (l[i] + r[i])
                    };
                    let band_sig = b.det_svf.process(key_mono).abs();
                    let coef = if band_sig > b.det_env { det_att } else { det_rel };
                    b.det_env = flush_denormal(band_sig + coef * (b.det_env - band_sig));
                    if (i & 7) == 0 {
                        let env_db = lin_to_db(b.det_env);
                        let over = (env_db - b.dyn_threshold_db).max(0.0);
                        let frac = clamp(over / 18.0, 0.0, 1.0);
                        let target_dyn = frac * b.dyn_range_db;
                        if (target_dyn - b.cur_dyn_gain).abs() > 0.02 {
                            b.cur_dyn_gain = target_dyn;
                            let g = clamp(b.gain_db + b.cur_dyn_gain, -24.0, 24.0);
                            b.svf_a.configure(b.kind, b.freq, b.q, g, sr);
                            b.svf_b.configure(b.kind, b.freq, b.q, g, sr);
                        }
                    }
                }

                match b.mode {
                    ChannelMode::Stereo => {
                        l[i] = b.svf_a.process(l[i]);
                        r[i] = b.svf_b.process(r[i]);
                    }
                    ChannelMode::Mid => {
                        let m = 0.5 * (l[i] + r[i]);
                        let s = 0.5 * (l[i] - r[i]);
                        let mp = b.svf_a.process(m);
                        l[i] = mp + s;
                        r[i] = mp - s;
                    }
                    ChannelMode::Side => {
                        let m = 0.5 * (l[i] + r[i]);
                        let s = 0.5 * (l[i] - r[i]);
                        let sp = b.svf_b.process(s);
                        l[i] = m + sp;
                        r[i] = m - sp;
                    }
                    ChannelMode::Left => {
                        l[i] = b.svf_a.process(l[i]);
                    }
                    ChannelMode::Right => {
                        r[i] = b.svf_b.process(r[i]);
                    }
                }
            }
        }

        if self.output_gain_db.abs() > 1e-4 {
            let g = db_to_lin(self.output_gain_db);
            for i in 0..n {
                l[i] = flush_denormal(l[i] * g);
                r[i] = flush_denormal(r[i] * g);
            }
        }
    }
}
