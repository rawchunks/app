use crate::devices::Context;
use crate::math::{clamp, db_to_lin, flush_denormal, lin_to_db, DelayLine, FilterKind, Svf};

/// Dynamics Compressor: VCA, FET, Opto, and 3-Band LR4 Multiband topologies,
/// with external sidechain key, sidechain HPF, lookahead PDC, parallel mix, and live GR telemetry.
pub struct Compressor {
    sr: f64,
    pub threshold_db: f64,
    pub ratio: f64,
    pub attack_sec: f64,
    pub release_sec: f64,
    pub knee_db: f64,
    pub makeup_db: f64,
    pub sc_hpf_hz: f64,
    pub mix: f64,
    pub mode: u32, // 0=VCA, 1=FET, 2=Opto, 3=Multiband
    pub lookahead_ms: f64,
    pub use_sidechain: bool,

    env_db: f64,
    opto_mem: f64,
    last_gr_db: f64,

    sc_hpf_l: Svf,
    sc_hpf_r: Svf,
    la_l: DelayLine,
    la_r: DelayLine,

    // 3-band multiband crossover (250 Hz, 3500 Hz)
    mb_lp_l: [Svf; 2],
    mb_lp_r: [Svf; 2],
    mb_hp_l: [Svf; 2],
    mb_hp_r: [Svf; 2],
    mb_env: [f64; 3],
}

impl Compressor {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let max_la = ((s * 0.025) as usize).max(64);
        let mut c = Self {
            sr: s,
            threshold_db: -18.0,
            ratio: 4.0,
            attack_sec: 0.005,
            release_sec: 0.15,
            knee_db: 6.0,
            makeup_db: 0.0,
            sc_hpf_hz: 20.0,
            mix: 1.0,
            mode: 0,
            lookahead_ms: 0.0,
            use_sidechain: false,
            env_db: -120.0,
            opto_mem: 0.0,
            last_gr_db: 0.0,
            sc_hpf_l: Svf::new(),
            sc_hpf_r: Svf::new(),
            la_l: DelayLine::new(max_la),
            la_r: DelayLine::new(max_la),
            mb_lp_l: [Svf::new(), Svf::new()],
            mb_lp_r: [Svf::new(), Svf::new()],
            mb_hp_l: [Svf::new(), Svf::new()],
            mb_hp_r: [Svf::new(), Svf::new()],
            mb_env: [-120.0; 3],
        };
        c.update_filters();
        c
    }

    fn update_filters(&mut self) {
        self.sc_hpf_l
            .configure(FilterKind::HighPass, self.sc_hpf_hz.max(20.0), 0.707, 0.0, self.sr);
        self.sc_hpf_r
            .configure(FilterKind::HighPass, self.sc_hpf_hz.max(20.0), 0.707, 0.0, self.sr);
        self.mb_lp_l[0].configure(FilterKind::LowPass, 250.0, 0.707, 0.0, self.sr);
        self.mb_lp_r[0].configure(FilterKind::LowPass, 250.0, 0.707, 0.0, self.sr);
        self.mb_hp_l[0].configure(FilterKind::HighPass, 250.0, 0.707, 0.0, self.sr);
        self.mb_hp_r[0].configure(FilterKind::HighPass, 250.0, 0.707, 0.0, self.sr);
        self.mb_lp_l[1].configure(FilterKind::LowPass, 3500.0, 0.707, 0.0, self.sr);
        self.mb_lp_r[1].configure(FilterKind::LowPass, 3500.0, 0.707, 0.0, self.sr);
        self.mb_hp_l[1].configure(FilterKind::HighPass, 3500.0, 0.707, 0.0, self.sr);
        self.mb_hp_r[1].configure(FilterKind::HighPass, 3500.0, 0.707, 0.0, self.sr);
    }

    pub fn latency_samples(&self) -> usize {
        if self.lookahead_ms <= 0.01 {
            0
        } else {
            ((self.lookahead_ms * 0.001 * self.sr).round() as usize).min(1024)
        }
    }

    #[inline]
    pub fn gr_db(&self) -> f64 {
        self.last_gr_db
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.threshold_db = clamp(value, -60.0, 0.0),
            1 => self.ratio = clamp(value, 1.0, 20.0),
            2 => self.attack_sec = clamp(value, 0.0005, 0.25),
            3 => self.release_sec = clamp(value, 0.01, 2.5),
            4 => self.knee_db = clamp(value, 0.0, 24.0),
            5 => self.makeup_db = clamp(value, -12.0, 24.0),
            6 => {
                self.sc_hpf_hz = clamp(value, 20.0, 500.0);
                self.update_filters();
            }
            7 => self.mix = clamp(value, 0.0, 1.0),
            8 => self.mode = value.round().clamp(0.0, 3.0) as u32,
            9 => {
                self.lookahead_ms = clamp(value, 0.0, 20.0);
                let la = self.latency_samples();
                if la > 0 {
                    self.la_l.ensure_len(la + 16);
                    self.la_r.ensure_len(la + 16);
                }
            }
            10 => self.use_sidechain = value >= 0.5,
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.threshold_db,
            1 => self.ratio,
            2 => self.attack_sec,
            3 => self.release_sec,
            4 => self.knee_db,
            5 => self.makeup_db,
            6 => self.sc_hpf_hz,
            7 => self.mix,
            8 => self.mode as f64,
            9 => self.lookahead_ms,
            10 => if self.use_sidechain { 1.0 } else { 0.0 },
            _ => 0.0,
        }
    }

    #[inline(always)]
    fn compute_gr(&self, in_db: f64) -> f64 {
        let th = self.threshold_db;
        let r = self.ratio.max(1.0);
        let k = self.knee_db;
        let over = in_db - th;
        if k > 0.01 && (2.0 * over).abs() <= k {
            let x = over + 0.5 * k;
            -((1.0 - 1.0 / r) * x * x / (2.0 * k))
        } else if over > 0.0 {
            -(over * (1.0 - 1.0 / r))
        } else {
            0.0
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let makeup = db_to_lin(self.makeup_db);
        let mix = self.mix;
        let dry_mix = 1.0 - mix;
        let la = self.latency_samples();
        let sc_pair = if self.use_sidechain {
            ctx.sc_l.zip(ctx.sc_r)
        } else {
            None
        };

        let att_scale = match self.mode {
            1 => 0.35, // FET ultra-fast
            2 => 2.0,  // Opto gentler attack
            _ => 1.0,
        };
        let att_coef = (-1.0 / ((self.attack_sec * att_scale).max(0.0002) * sr)).exp();
        let base_rel = (-1.0 / (self.release_sec.max(0.01) * sr)).exp();

        let mut min_gr_db = 0.0_f64;

        if self.mode == 3 {
            // 3-band Multiband compression
            for i in 0..n {
                let dry_l = l[i];
                let dry_r = r[i];
                let (sig_l, sig_r) = if la > 0 {
                    self.la_l.push(dry_l);
                    self.la_r.push(dry_r);
                    (self.la_l.read_int(la), self.la_r.read_int(la))
                } else {
                    (dry_l, dry_r)
                };

                let low_l = self.mb_lp_l[0].process(sig_l);
                let low_r = self.mb_lp_r[0].process(sig_r);
                let hi_rest_l = self.mb_hp_l[0].process(sig_l);
                let hi_rest_r = self.mb_hp_r[0].process(sig_r);
                let mid_l = self.mb_lp_l[1].process(hi_rest_l);
                let mid_r = self.mb_lp_r[1].process(hi_rest_r);
                let high_l = self.mb_hp_l[1].process(hi_rest_l);
                let high_r = self.mb_hp_r[1].process(hi_rest_r);

                let bands = [(low_l, low_r), (mid_l, mid_r), (high_l, high_r)];
                let mut sum_l = 0.0;
                let mut sum_r = 0.0;
                let mut avg_gr = 0.0;

                for (b, &(bl, br)) in bands.iter().enumerate() {
                    let peak_db = lin_to_db(bl.abs().max(br.abs()));
                    let c = if peak_db > self.mb_env[b] { att_coef } else { base_rel };
                    self.mb_env[b] = peak_db + c * (self.mb_env[b] - peak_db);
                    let gr = self.compute_gr(self.mb_env[b]);
                    let g = db_to_lin(gr);
                    sum_l += bl * g;
                    sum_r += br * g;
                    avg_gr += gr;
                }
                let band_gr = avg_gr / 3.0;
                if band_gr < min_gr_db {
                    min_gr_db = band_gr;
                }
                l[i] = flush_denormal(sig_l * dry_mix + sum_l * makeup * mix);
                r[i] = flush_denormal(sig_r * dry_mix + sum_r * makeup * mix);
            }
            self.last_gr_db = min_gr_db;
            return;
        }

        for i in 0..n {
            let raw_l = l[i];
            let raw_r = r[i];

            let (mut key_l, mut key_r) = if let Some((sl, sr_buf)) = sc_pair {
                (
                    sl.get(i).copied().unwrap_or(0.0),
                    sr_buf.get(i).copied().unwrap_or(0.0),
                )
            } else {
                (raw_l, raw_r)
            };

            if self.sc_hpf_hz > 25.0 {
                key_l = self.sc_hpf_l.process(key_l);
                key_r = self.sc_hpf_r.process(key_r);
            }

            let det_lin = key_l.abs().max(key_r.abs());
            let det_db = lin_to_db(det_lin);

            let rel_coef = if self.mode == 2 {
                // Opto program-dependent release tail
                let slow_sec = self.release_sec * (1.0 + self.opto_mem * 2.5);
                (-1.0 / (slow_sec * sr)).exp()
            } else {
                base_rel
            };

            let coef = if det_db > self.env_db { att_coef } else { rel_coef };
            self.env_db = det_db + coef * (self.env_db - det_db);
            let gr_db = self.compute_gr(self.env_db);
            if gr_db < min_gr_db {
                min_gr_db = gr_db;
            }
            if self.mode == 2 {
                let target_mem = clamp((-gr_db) / 18.0, 0.0, 1.0);
                self.opto_mem = flush_denormal(self.opto_mem + (target_mem - self.opto_mem) * 0.0005);
            }

            let (sig_l, sig_r) = if la > 0 {
                self.la_l.push(raw_l);
                self.la_r.push(raw_r);
                (self.la_l.read_int(la), self.la_r.read_int(la))
            } else {
                (raw_l, raw_r)
            };

            let gain = db_to_lin(gr_db) * makeup;
            let mut wl = sig_l * gain;
            let mut wr = sig_r * gain;
            if self.mode == 1 {
                // FET harmonic color
                wl = (wl * 1.08).tanh() * 0.96;
                wr = (wr * 1.08).tanh() * 0.96;
            }

            l[i] = flush_denormal(sig_l * dry_mix + wl * mix);
            r[i] = flush_denormal(sig_r * dry_mix + wr * mix);
        }

        self.last_gr_db = min_gr_db;
    }

    pub fn release(&mut self) {
        self.la_l.release();
        self.la_r.release();
        self.env_db = -120.0;
        self.last_gr_db = 0.0;
    }
}
