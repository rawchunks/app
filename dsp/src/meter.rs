use crate::devices::limiter::TruePeak4x;
use crate::math::{clamp, flush_denormal, lin_to_db, Biquad, TWO_PI};
use core::f64::consts::PI;

pub const FFT_SIZE: usize = 4096;
pub const SPECTRUM_BINS: usize = 128;
pub const MAX_TRACK_METERS: usize = 64;
pub const TRACK_METER_STRIDE: usize = 8;
pub const SPECTRUM_OFFSET: usize = 24;
pub const TRACKS_OFFSET: usize = SPECTRUM_OFFSET + SPECTRUM_BINS; // 152
pub const TELEMETRY_LEN: usize = TRACKS_OFFSET + MAX_TRACK_METERS * TRACK_METER_STRIDE; // 664

const HIST_BINS: usize = 1024; // -70.0 LUFS to +32.3 LUFS at 0.1 LU resolution
const HIST_MIN_LUFS: f64 = -70.0;

/// Compute exact ITU-R BS.1770-4 K-weighting stage 1 (high-shelf) & stage 2 (RLB HPF) for any sample rate.
fn k_weighting_filters(sr: f64) -> (Biquad, Biquad) {
    let fs = sr.max(8000.0);

    // Stage 1: Acoustic head high-shelf (+3.99984385 dB @ 1681.974 Hz, Q = 0.7071752)
    let db = 3.999843853973347_f64;
    let f0 = 1681.974450955533_f64;
    let q = 0.7071752369554196_f64;
    let k = (PI * f0 / fs).tan();
    let vh = 10.0_f64.powf(db / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let a0 = 1.0 + k / q + k * k;
    let s1 = Biquad::from_coeffs(
        (vh + vb * k / q + k * k) / a0,
        2.0 * (k * k - vh) / a0,
        (vh - vb * k / q + k * k) / a0,
        2.0 * (k * k - 1.0) / a0,
        (1.0 - k / q + k * k) / a0,
    );

    // Stage 2: RLB high-pass (38.13547 Hz, Q = 0.500327)
    let f2 = 38.13547087602444_f64;
    let q2 = 0.5003270373238773_f64;
    let k2 = (PI * f2 / fs).tan();
    let d2 = 1.0 + k2 / q2 + k2 * k2;
    let s2 = Biquad::from_coeffs(
        1.0 / d2,
        -2.0 / d2,
        1.0 / d2,
        2.0 * (k2 * k2 - 1.0) / d2,
        (1.0 - k2 / q2 + k2 * k2) / d2,
    );

    (s1, s2)
}

/// Real-time 120Hz master telemetry, ITU-R BS.1770-4 / EBU R128 loudness (M/S/I/LRA),
/// 4x polyphase True Peak L/R, Phase Correlation (-1..+1), and 4096-pt Hann FFT -> 128-bin
/// perceptual log-spaced spectrum (zero mid-band cliff, zero heap allocations in process).
pub struct Meter {
    sr: f64,
    // K-weighting biquad cascades
    kw1_l: Biquad,
    kw2_l: Biquad,
    kw1_r: Biquad,
    kw2_r: Biquad,

    // 100ms sliding energy blocks for Momentary (400ms = 4 blocks) & Short-Term (3s = 30 blocks)
    block_len: usize,
    block_count: usize,
    block_energy_sum: f64,
    ring_100ms: [f64; 32], // ring of last 30 100ms mean-square stereo energies
    ring_pos: usize,
    ring_filled: usize,

    // Zero-alloc fixed 0.1-LU histograms for exact BS.1770-4 Integrated LUFS & EBU Tech 3342 LRA
    int_hist: Vec<u32>,
    int_total_blocks: u64,
    st_hist: Vec<u32>,
    st_total_blocks: u64,

    // Loudness readouts
    pub lufs_m: f64,
    pub lufs_s: f64,
    pub lufs_i: f64,
    pub lra: f64,

    // 4x True Peak
    tp: TruePeak4x,
    pub tp_l_lin: f64,
    pub tp_r_lin: f64,

    // Peak, RMS & Phase correlation
    pub peak_l: f64,
    pub peak_r: f64,
    pub rms_l: f64,
    pub rms_r: f64,
    corr_lr: f64,
    corr_ll: f64,
    corr_rr: f64,
    pub phase_corr: f64,

    // 4096-pt Hann FFT -> 128-bin perceptual log-spaced spectrum (pre-allocated once!)
    fft_ring: Vec<f64>,
    fft_write: usize,
    fft_since_run: usize,
    hann: Vec<f64>,
    fft_re: Vec<f64>,
    fft_im: Vec<f64>,
    fft_mag: Vec<f64>,
    tw_re: Vec<f64>,
    tw_im: Vec<f64>,
    pub spectrum_db: [f32; SPECTRUM_BINS],

    // Flat telemetry export buffer read by host / AudioWorklet
    pub telemetry: Vec<f32>,
}

impl Meter {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let (kw1_l, kw2_l) = k_weighting_filters(s);
        let (kw1_r, kw2_r) = k_weighting_filters(s);
        let block_len = ((s * 0.1).round() as usize).max(64);

        let mut hann = vec![0.0_f64; FFT_SIZE];
        for (i, h) in hann.iter_mut().enumerate() {
            *h = 0.5 * (1.0 - (TWO_PI * (i as f64) / (FFT_SIZE as f64)).cos());
        }

        let half = FFT_SIZE / 2;
        let mut tw_re = vec![0.0_f64; half];
        let mut tw_im = vec![0.0_f64; half];
        for k in 0..half {
            let angle = -TWO_PI * (k as f64) / (FFT_SIZE as f64);
            tw_re[k] = angle.cos();
            tw_im[k] = angle.sin();
        }

        let mut telemetry = vec![0.0_f32; TELEMETRY_LEN];
        telemetry[4] = s as f32;
        telemetry[10] = -120.0;
        telemetry[11] = -120.0;
        telemetry[12] = -120.0;
        telemetry[14] = -120.0;
        telemetry[15] = -120.0;
        telemetry[23] = SPECTRUM_BINS as f32;
        for b in 0..SPECTRUM_BINS {
            telemetry[SPECTRUM_OFFSET + b] = -96.0;
        }

        Self {
            sr: s,
            kw1_l,
            kw2_l,
            kw1_r,
            kw2_r,
            block_len,
            block_count: 0,
            block_energy_sum: 0.0,
            ring_100ms: [0.0; 32],
            ring_pos: 0,
            ring_filled: 0,
            int_hist: vec![0u32; HIST_BINS],
            int_total_blocks: 0,
            st_hist: vec![0u32; HIST_BINS],
            st_total_blocks: 0,
            lufs_m: -120.0,
            lufs_s: -120.0,
            lufs_i: -120.0,
            lra: 0.0,
            tp: TruePeak4x::new(),
            tp_l_lin: 0.0,
            tp_r_lin: 0.0,
            peak_l: 0.0,
            peak_r: 0.0,
            rms_l: 0.0,
            rms_r: 0.0,
            corr_lr: 0.0,
            corr_ll: 0.0,
            corr_rr: 0.0,
            phase_corr: 0.0,
            fft_ring: vec![0.0; FFT_SIZE],
            fft_write: 0,
            fft_since_run: 0,
            hann,
            fft_re: vec![0.0; FFT_SIZE],
            fft_im: vec![0.0; FFT_SIZE],
            fft_mag: vec![0.0; FFT_SIZE / 2 + 1],
            tw_re,
            tw_im,
            spectrum_db: [-96.0; SPECTRUM_BINS],
            telemetry,
        }
    }

    pub fn reset(&mut self) {
        self.kw1_l.reset();
        self.kw2_l.reset();
        self.kw1_r.reset();
        self.kw2_r.reset();
        self.block_count = 0;
        self.block_energy_sum = 0.0;
        self.ring_100ms.fill(0.0);
        self.ring_pos = 0;
        self.ring_filled = 0;
        self.int_hist.fill(0);
        self.int_total_blocks = 0;
        self.st_hist.fill(0);
        self.st_total_blocks = 0;
        self.lufs_m = -120.0;
        self.lufs_s = -120.0;
        self.lufs_i = -120.0;
        self.lra = 0.0;
        self.tp.reset();
        self.tp_l_lin = 0.0;
        self.tp_r_lin = 0.0;
        self.peak_l = 0.0;
        self.peak_r = 0.0;
        self.rms_l = 0.0;
        self.rms_r = 0.0;
        self.corr_lr = 0.0;
        self.corr_ll = 0.0;
        self.corr_rr = 0.0;
        self.phase_corr = 0.0;
        self.fft_ring.fill(0.0);
        self.fft_mag.fill(0.0);
        self.fft_write = 0;
        self.fft_since_run = 0;
        self.spectrum_db.fill(-96.0);
        self.telemetry.fill(0.0);
        self.telemetry[4] = self.sr as f32;
        self.telemetry[10] = -120.0;
        self.telemetry[11] = -120.0;
        self.telemetry[12] = -120.0;
        self.telemetry[14] = -120.0;
        self.telemetry[15] = -120.0;
        self.telemetry[23] = SPECTRUM_BINS as f32;
        for b in 0..SPECTRUM_BINS {
            self.telemetry[SPECTRUM_OFFSET + b] = -96.0;
        }
    }

    #[inline]
    fn energy_to_lufs(mean_sq: f64) -> f64 {
        if mean_sq <= 1e-12 {
            -120.0
        } else {
            -0.691 + 10.0 * mean_sq.log10()
        }
    }

    #[inline]
    fn lufs_to_hist_bin(lufs: f64) -> Option<usize> {
        if lufs < HIST_MIN_LUFS {
            return None;
        }
        let idx = ((lufs - HIST_MIN_LUFS) * 10.0).floor() as isize;
        if idx < 0 {
            None
        } else {
            Some((idx as usize).min(HIST_BINS - 1))
        }
    }

    fn update_gated_loudness(&mut self) {
        // Momentary = average of last 4 x 100ms blocks (400ms)
        let m_count = self.ring_filled.min(4);
        if m_count > 0 {
            let mut sum_m = 0.0;
            for k in 0..m_count {
                let idx = (self.ring_pos + 32 - 1 - k) & 31;
                sum_m += self.ring_100ms[idx];
            }
            let mean_m = sum_m / (m_count as f64);
            self.lufs_m = Self::energy_to_lufs(mean_m);

            // Feed 400ms gated block into Integrated LUFS histogram (absolute gate -70 LUFS)
            if m_count == 4 {
                if let Some(bin) = Self::lufs_to_hist_bin(self.lufs_m) {
                    self.int_hist[bin] = self.int_hist[bin].saturating_add(1);
                    self.int_total_blocks += 1;
                }
            }
        }

        // Short-Term = average of last 30 x 100ms blocks (3s)
        let s_count = self.ring_filled.min(30);
        if s_count > 0 {
            let mut sum_s = 0.0;
            for k in 0..s_count {
                let idx = (self.ring_pos + 32 - 1 - k) & 31;
                sum_s += self.ring_100ms[idx];
            }
            let mean_s = sum_s / (s_count as f64);
            self.lufs_s = Self::energy_to_lufs(mean_s);

            if s_count >= 10 {
                if let Some(bin) = Self::lufs_to_hist_bin(self.lufs_s) {
                    self.st_hist[bin] = self.st_hist[bin].saturating_add(1);
                    self.st_total_blocks += 1;
                }
            }
        }

        // Dual-stage BS.1770-4 Integrated LUFS (-70 LUFS abs, then -10 LU relative)
        if self.int_total_blocks > 0 {
            let mut sum_abs = 0.0;
            let mut cnt_abs = 0u64;
            for (b, &c) in self.int_hist.iter().enumerate() {
                if c > 0 {
                    let lufs_b = HIST_MIN_LUFS + (b as f64 + 0.5) * 0.1;
                    let energy = 10.0_f64.powf((lufs_b + 0.691) * 0.1);
                    sum_abs += energy * (c as f64);
                    cnt_abs += c as u64;
                }
            }
            if cnt_abs > 0 {
                let ungated = Self::energy_to_lufs(sum_abs / cnt_abs as f64);
                let rel_gate = ungated - 10.0;
                let mut sum_rel = 0.0;
                let mut cnt_rel = 0u64;
                for (b, &c) in self.int_hist.iter().enumerate() {
                    if c > 0 {
                        let lufs_b = HIST_MIN_LUFS + (b as f64 + 0.5) * 0.1;
                        if lufs_b >= rel_gate {
                            let energy = 10.0_f64.powf((lufs_b + 0.691) * 0.1);
                            sum_rel += energy * (c as f64);
                            cnt_rel += c as u64;
                        }
                    }
                }
                if cnt_rel > 0 {
                    self.lufs_i = Self::energy_to_lufs(sum_rel / cnt_rel as f64);
                }
            }
        }

        // EBU Tech 3342 LRA (10th to 95th percentile of short-term blocks above -20 LU relative gate)
        if self.st_total_blocks >= 2 {
            let mut sum_st = 0.0;
            let mut cnt_st = 0u64;
            for (b, &c) in self.st_hist.iter().enumerate() {
                if c > 0 {
                    let lufs_b = HIST_MIN_LUFS + (b as f64 + 0.5) * 0.1;
                    let energy = 10.0_f64.powf((lufs_b + 0.691) * 0.1);
                    sum_st += energy * (c as f64);
                    cnt_st += c as u64;
                }
            }
            if cnt_st > 0 {
                let st_avg = Self::energy_to_lufs(sum_st / cnt_st as f64);
                let rel_gate = st_avg - 20.0;
                let mut gated_total = 0u64;
                for (b, &c) in self.st_hist.iter().enumerate() {
                    let lufs_b = HIST_MIN_LUFS + (b as f64 + 0.5) * 0.1;
                    if lufs_b >= rel_gate {
                        gated_total += c as u64;
                    }
                }
                if gated_total >= 2 {
                    let p10_target = ((gated_total as f64) * 0.10).ceil() as u64;
                    let p95_target = ((gated_total as f64) * 0.95).ceil() as u64;
                    let mut acc = 0u64;
                    let mut p10 = 0.0;
                    let mut p95 = 0.0;
                    let mut found_10 = false;
                    for (b, &c) in self.st_hist.iter().enumerate() {
                        let lufs_b = HIST_MIN_LUFS + (b as f64 + 0.5) * 0.1;
                        if lufs_b >= rel_gate && c > 0 {
                            acc += c as u64;
                            if !found_10 && acc >= p10_target {
                                p10 = lufs_b;
                                found_10 = true;
                            }
                            if acc >= p95_target {
                                p95 = lufs_b;
                                break;
                            }
                        }
                    }
                    self.lra = (p95 - p10).max(0.0);
                }
            }
        }
    }

    /// Iterative Cooley-Tukey radix-2 FFT (4096-point, zero allocations) +
    /// cliff-free 128-bin perceptual log-spaced spectrum (20 Hz..20 kHz).
    fn compute_spectrum(&mut self) {
        let n = FFT_SIZE;
        let mask = n - 1;

        // Copy circular ring in chronological order with Hann window
        for i in 0..n {
            let idx = (self.fft_write + i) & mask;
            self.fft_re[i] = self.fft_ring[idx] * self.hann[i];
            self.fft_im[i] = 0.0;
        }

        // Bit-reversal permutation
        let mut j = 0usize;
        for i in 1..n {
            let mut bit = n >> 1;
            while j & bit != 0 {
                j ^= bit;
                bit >>= 1;
            }
            j ^= bit;
            if i < j {
                self.fft_re.swap(i, j);
                self.fft_im.swap(i, j);
            }
        }

        // Butterfly stages using precomputed twiddle tables
        let mut len = 2usize;
        while len <= n {
            let half = len >> 1;
            let step = n / len;
            let mut i = 0usize;
            while i < n {
                for k in 0..half {
                    let tw_idx = k * step;
                    let wr = self.tw_re[tw_idx];
                    let wi = self.tw_im[tw_idx];
                    let u = i + k;
                    let v = u + half;
                    let vr = self.fft_re[v];
                    let vi = self.fft_im[v];
                    let tr = vr * wr - vi * wi;
                    let ti = vr * wi + vi * wr;
                    self.fft_re[v] = self.fft_re[u] - tr;
                    self.fft_im[v] = self.fft_im[u] - ti;
                    self.fft_re[u] += tr;
                    self.fft_im[u] += ti;
                }
                i += len;
            }
            len <<= 1;
        }

        // Coherent-gain normalized power spectrum with Welch temporal smoothing (eliminates Rayleigh noise jitter)
        let norm = 4.0 / (n as f64);
        let norm_sq = norm * norm;
        let half_n = n / 2;
        for k in 0..=half_n {
            let re = self.fft_re[k];
            let im = self.fft_im[k];
            let p = (re * re + im * im) * norm_sq;
            // Smooth temporal Welch EMA (fast attack, musical release)
            let prev = self.fft_mag[k];
            let alpha = if p > prev { 0.45 } else { 0.20 };
            self.fft_mag[k] = flush_denormal(prev + (p - prev) * alpha);
        }

        // Smooth C-infinity 128-bin perceptual log-spaced mapping (20 Hz..20 kHz, ZERO mid-band cliff!)
        let f_min = 20.0_f64;
        let f_max = (self.sr * 0.48).min(20000.0);
        let ratio = f_max / f_min;
        let bin_scale = (n as f64) / self.sr;

        for i in 0..SPECTRUM_BINS {
            let t0 = (i as f64) / (SPECTRUM_BINS as f64);
            let t1 = ((i + 1) as f64) / (SPECTRUM_BINS as f64);
            let f_lo = f_min * ratio.powf(t0);
            let f_hi = f_min * ratio.powf(t1);
            let f_c = (f_lo * f_hi).sqrt();

            let b_c = clamp(f_c * bin_scale, 0.5, (half_n - 1) as f64);
            let half_w = (0.5 * (f_hi - f_lo) * bin_scale).max(0.85);
            let k_start = ((b_c - half_w).floor().max(1.0) as usize).min(half_n);
            let k_end = ((b_c + half_w).ceil().min(half_n as f64) as usize).max(k_start);

            let mut w_pow = 0.0;
            let mut w_sum = 0.0;
            for k in k_start..=k_end {
                let d = ((k as f64) - b_c).abs() / half_w;
                if d < 1.0 {
                    // Smooth raised-cosine kernel across fractional FFT bins (zero branch discontinuity!)
                    let w = 0.5 * (1.0 + (PI * d).cos());
                    w_pow += self.fft_mag[k] * w;
                    w_sum += w;
                }
            }
            let mean_pow = if w_sum > 1e-9 {
                w_pow / w_sum
            } else {
                let k0 = (b_c.floor() as usize).min(half_n);
                self.fft_mag[k0]
            };
            let mag = mean_pow.sqrt();
            let target_db = clamp(lin_to_db(mag), -96.0, 12.0) as f32;
            let prev = self.spectrum_db[i];
            let smooth = if target_db > prev {
                prev + (target_db - prev) * 0.65
            } else {
                prev + (target_db - prev) * 0.30
            };
            self.spectrum_db[i] = smooth;
        }
    }

    pub fn analyze_block(&mut self, l: &[f64], r: &[f64], frames: usize) {
        let n = frames.min(l.len()).min(r.len());
        if n == 0 {
            return;
        }

        let mut blk_peak_l = 0.0_f64;
        let mut blk_peak_r = 0.0_f64;
        let mut blk_sq_l = 0.0_f64;
        let mut blk_sq_r = 0.0_f64;
        let mut blk_tp_l = 0.0_f64;
        let mut blk_tp_r = 0.0_f64;
        let corr_coef = (-1.0 / (0.12 * self.sr)).exp();
        let fft_mask = FFT_SIZE - 1;

        for i in 0..n {
            let sl = flush_denormal(l[i]);
            let sr_s = flush_denormal(r[i]);

            blk_peak_l = blk_peak_l.max(sl.abs());
            blk_peak_r = blk_peak_r.max(sr_s.abs());
            blk_sq_l += sl * sl;
            blk_sq_r += sr_s * sr_s;

            // 4x True Peak
            let (tpl, tpr) = self.tp.process(sl, sr_s);
            blk_tp_l = blk_tp_l.max(tpl);
            blk_tp_r = blk_tp_r.max(tpr);

            // Phase correlation EMA
            self.corr_lr = flush_denormal(sl * sr_s + corr_coef * (self.corr_lr - sl * sr_s));
            self.corr_ll = flush_denormal(sl * sl + corr_coef * (self.corr_ll - sl * sl));
            self.corr_rr = flush_denormal(sr_s * sr_s + corr_coef * (self.corr_rr - sr_s * sr_s));

            // K-weighted BS.1770 energy accumulation
            let kl = self.kw2_l.process(self.kw1_l.process(sl));
            let kr = self.kw2_r.process(self.kw1_r.process(sr_s));
            self.block_energy_sum += kl * kl + kr * kr;
            self.block_count += 1;
            if self.block_count >= self.block_len {
                let mean_sq = self.block_energy_sum / (self.block_count as f64);
                self.ring_100ms[self.ring_pos] = mean_sq;
                self.ring_pos = (self.ring_pos + 1) & 31;
                if self.ring_filled < 30 {
                    self.ring_filled += 1;
                }
                self.block_energy_sum = 0.0;
                self.block_count = 0;
                self.update_gated_loudness();
            }

            // FFT ring push
            self.fft_ring[self.fft_write] = 0.5 * (sl + sr_s);
            self.fft_write = (self.fft_write + 1) & fft_mask;
            self.fft_since_run += 1;
        }

        // Smooth decay on peaks & true peaks for responsive 120Hz UI bars
        let decay = (-((n as f64) / (0.18 * self.sr))).exp();
        self.peak_l = blk_peak_l.max(self.peak_l * decay);
        self.peak_r = blk_peak_r.max(self.peak_r * decay);
        self.tp_l_lin = blk_tp_l.max(self.tp_l_lin * decay);
        self.tp_r_lin = blk_tp_r.max(self.tp_r_lin * decay);
        self.rms_l = (blk_sq_l / n as f64).sqrt();
        self.rms_r = (blk_sq_r / n as f64).sqrt();

        let denom = (self.corr_ll * self.corr_rr).sqrt();
        self.phase_corr = if denom > 1e-12 {
            clamp(self.corr_lr / denom, -1.0, 1.0)
        } else {
            0.0
        };

        // Run 4096-pt FFT at ~120 Hz cadence (every 384 samples @ 48 kHz)
        let fft_hop = ((self.sr / 120.0).round() as usize).clamp(128, 1024);
        if self.fft_since_run >= fft_hop {
            self.fft_since_run = 0;
            self.compute_spectrum();
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn write_telemetry(
        &mut self,
        playhead_sec: f64,
        playing: bool,
        bpm: f64,
        total_pdc: usize,
        comp_gr_db: f64,
        limiter_gr_db: f64,
        active_voices: usize,
        clip_bytes: usize,
        master_dim: bool,
        track_records: &[(u32, f32, f32, f32, f32, f32, u32, u32)],
    ) {
        let t = &mut self.telemetry;
        t[0] = playhead_sec as f32;
        t[1] = if playing { 1.0 } else { 0.0 };
        t[2] = bpm as f32;
        t[3] = total_pdc as f32;
        t[4] = self.sr as f32;
        t[5] = self.peak_l as f32;
        t[6] = self.peak_r as f32;
        t[7] = self.rms_l as f32;
        t[8] = self.rms_r as f32;
        t[9] = (comp_gr_db + limiter_gr_db).min(0.0) as f32;
        t[10] = self.lufs_m as f32;
        t[11] = self.lufs_s as f32;
        t[12] = self.lufs_i as f32;
        t[13] = self.lra as f32;
        t[14] = lin_to_db(self.tp_l_lin) as f32;
        t[15] = lin_to_db(self.tp_r_lin) as f32;
        t[16] = self.phase_corr as f32;
        t[17] = comp_gr_db as f32;
        t[18] = limiter_gr_db as f32;
        t[19] = active_voices as f32;
        let tc = track_records.len().min(MAX_TRACK_METERS);
        t[20] = tc as f32;
        t[21] = clip_bytes as f32;
        t[22] = if master_dim { 1.0 } else { 0.0 };
        t[23] = SPECTRUM_BINS as f32;

        t[SPECTRUM_OFFSET..SPECTRUM_OFFSET + SPECTRUM_BINS].copy_from_slice(&self.spectrum_db);

        for (k, rec) in track_records.iter().take(tc).enumerate() {
            let base = TRACKS_OFFSET + k * TRACK_METER_STRIDE;
            t[base] = rec.0 as f32;
            t[base + 1] = rec.1;
            t[base + 2] = rec.2;
            t[base + 3] = rec.3;
            t[base + 4] = rec.4;
            t[base + 5] = rec.5;
            t[base + 6] = rec.6 as f32;
            t[base + 7] = rec.7 as f32;
        }
    }
}
