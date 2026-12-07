use crate::devices::Context;
use crate::math::{clamp, flush_denormal};
use core::f64::consts::PI;
use core::sync::atomic::{AtomicUsize, Ordering};
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use rustfft::num_complex::Complex;
use std::sync::Arc;

pub const PITCH_FFT_SIZE: usize = 2048;
pub const PITCH_HALF_FFT: usize = PITCH_FFT_SIZE / 2 + 1; // 1025
pub const PITCH_HOP_SIZE: usize = 512; // 4x overlap (75%)
pub const PITCH_LATENCY_SAMPLES: usize = PITCH_FFT_SIZE - PITCH_HOP_SIZE; // 1536 exact COLA latency

const CEP_FFT_SIZE: usize = 512;
const CEP_HALF_FFT: usize = CEP_FFT_SIZE / 2 + 1; // 257 (4:1 decimated log-spectrum)
const TWO_PI: f64 = 2.0 * PI;
static NEXT_HOP_STAGGER: AtomicUsize = AtomicUsize::new(0);

#[inline(always)]
fn princarg(phase: f64) -> f64 {
    let mut p = (phase + PI).rem_euclid(TWO_PI) - PI;
    if p <= -PI {
        p += TWO_PI;
    }
    p
}

/// Real-time 64-bit Polyphonic Peak-Phase-Locked STFT Pitch & Cepstral Formant Vocoder.
///
/// Key properties:
/// - `N = 2048`, `hop = 512` (4x overlap) with sqrt(Hann) analysis/synthesis windows (exact COLA).
/// - Laroche & Dolson / Signalsmith-style spectral-peak identity phase locking across peak regions
///   of influence so polyphonic chords and vocals stay coherent without hollow comb-filtering.
/// - High-frequency content (HFC) spectral-flux transient detector resets synthesis phase on sharp
///   onsets to preserve percussive & consonant punch.
/// - Stereo inter-channel phase locking computed from mid/dominant channel + exact L/R phase delta.
/// - True log-magnitude cepstral liftering separates vocal-tract spectral envelope E[k] from harmonic
///   fine structure H[k] = |X[k]| / E[k] for authentic independent formant preservation/shifting.
/// - Strictly decoupled from time-stretching (clip time-stretch runs at clip level via Signalsmith Stretch).
/// - Zero allocations inside `process()`. Reports exact `PITCH_LATENCY_SAMPLES` (1536) to engine PDC.
pub struct Pitch {
    pub semitones: f64,  // -24..+24
    pub cents: f64,      // -100..+100
    pub formant: f64,    // -12..+12 semitones independent spectral envelope shift
    pub time_ratio: f64, // stored param only (clip time-stretch is decoupled, NEVER coupled to pitch)
    pub grain_ms: f64,   // compatibility param slot (FFT size is fixed for exact PDC)
    pub wet: f64,        // 0..1

    // Ring buffers (zero allocations in process)
    in_ring_l: Vec<f64>,
    in_ring_r: Vec<f64>,
    in_pos: usize,
    hop_fill: usize,
    hop_stagger: usize,

    out_ring_l: Vec<f64>,
    out_ring_r: Vec<f64>,
    out_read: usize,
    out_write: usize,

    // Precomputed windows & FFT plans
    window: Vec<f64>,
    lifter: Vec<f64>,
    r2c: Arc<dyn RealToComplex<f64>>,
    c2r: Arc<dyn ComplexToReal<f64>>,
    r2c_scratch: Vec<Complex<f64>>,
    c2r_scratch: Vec<Complex<f64>>,
    cep_r2c: Arc<dyn RealToComplex<f64>>,
    cep_c2r: Arc<dyn ComplexToReal<f64>>,
    cep_r2c_scratch: Vec<Complex<f64>>,
    cep_c2r_scratch: Vec<Complex<f64>>,
    cep_time: Vec<f64>,
    cep_spec: Vec<Complex<f64>>,

    // Reusable analysis/synthesis buffers (zero allocations per hop)
    time_buf: Vec<f64>,
    spec_l: Vec<Complex<f64>>,
    spec_r: Vec<Complex<f64>>,
    mag_l: Vec<f64>,
    mag_r: Vec<f64>,
    mag_m: Vec<f64>,
    phase_l: Vec<f64>,
    phase_r: Vec<f64>,
    phase_m: Vec<f64>,
    prev_phase_m: Vec<f64>,
    prev_mag_m: Vec<f64>,
    synth_phase_m: Vec<f64>,
    next_synth_phase_m: Vec<f64>,

    env_l: Vec<f64>,
    env_r: Vec<f64>,
    fine_l: Vec<f64>,
    fine_r: Vec<f64>,

    out_mag_l: Vec<f64>,
    out_mag_r: Vec<f64>,
    out_phase_l: Vec<f64>,
    out_phase_r: Vec<f64>,
    bin_weight: Vec<f64>,

    peaks: Vec<usize>,
    avg_flux: f64,
    hop_count: u64,
}

impl Pitch {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let mut r_planner = RealFftPlanner::<f64>::new();
        let r2c = r_planner.plan_fft_forward(PITCH_FFT_SIZE);
        let c2r = r_planner.plan_fft_inverse(PITCH_FFT_SIZE);
        let r2c_scratch = r2c.make_scratch_vec();
        let c2r_scratch = c2r.make_scratch_vec();

        let cep_r2c = r_planner.plan_fft_forward(CEP_FFT_SIZE);
        let cep_c2r = r_planner.plan_fft_inverse(CEP_FFT_SIZE);
        let cep_r2c_scratch = cep_r2c.make_scratch_vec();
        let cep_c2r_scratch = cep_c2r.make_scratch_vec();

        // sqrt(Hann) analysis & synthesis window -> product is Hann, 4x overlap sums identically to 2.0
        let mut window = vec![0.0_f64; PITCH_FFT_SIZE];
        for (i, w) in window.iter_mut().enumerate() {
            let hann = 0.5 * (1.0 - (TWO_PI * (i as f64) / (PITCH_FFT_SIZE as f64)).cos());
            *w = hann.sqrt();
        }

        // Smooth raised-cosine low-quefrency cepstral lifter (~2.2 ms cutoff on 4:1 decimated log-spectrum)
        let q_cut = (((s * 0.0022) * 0.25).round() as usize).clamp(6, 48);
        let q_trans = (q_cut / 3).max(3);
        let mut lifter = vec![0.0_f64; CEP_HALF_FFT];
        lifter[0] = 1.0;
        for q in 1..CEP_HALF_FFT {
            lifter[q] = if q <= q_cut.saturating_sub(q_trans) {
                1.0
            } else if q < q_cut + q_trans {
                let t = (q - q_cut.saturating_sub(q_trans)) as f64 / (2 * q_trans) as f64;
                0.5 * (1.0 + (PI * t).cos())
            } else {
                0.0
            };
        }

        // Stagger initial STFT hop phase across 4 x 128-sample AudioWorklet quantums while keeping exact 1536 PDC
        let hop_stagger = (NEXT_HOP_STAGGER.fetch_add(1, Ordering::Relaxed) & 3) * 128;
        let out_ring_len = PITCH_FFT_SIZE * 2;
        Self {
            semitones: 0.0,
            cents: 0.0,
            formant: 0.0,
            time_ratio: 1.0,
            grain_ms: 42.67,
            wet: 1.0,

            in_ring_l: vec![0.0; PITCH_FFT_SIZE],
            in_ring_r: vec![0.0; PITCH_FFT_SIZE],
            in_pos: 0,
            hop_fill: hop_stagger,
            hop_stagger,

            out_ring_l: vec![0.0; out_ring_len],
            out_ring_r: vec![0.0; out_ring_len],
            out_read: 0,
            // Exact overlap-add write cursor compensated for hop_stagger -> invariant 1536-sample PDC
            out_write: PITCH_LATENCY_SAMPLES - hop_stagger,

            window,
            lifter,
            r2c,
            c2r,
            r2c_scratch,
            c2r_scratch,
            cep_r2c,
            cep_c2r,
            cep_r2c_scratch,
            cep_c2r_scratch,
            cep_time: vec![0.0; CEP_FFT_SIZE],
            cep_spec: vec![Complex::new(0.0, 0.0); CEP_HALF_FFT],

            time_buf: vec![0.0; PITCH_FFT_SIZE],
            spec_l: vec![Complex::new(0.0, 0.0); PITCH_HALF_FFT],
            spec_r: vec![Complex::new(0.0, 0.0); PITCH_HALF_FFT],
            mag_l: vec![0.0; PITCH_HALF_FFT],
            mag_r: vec![0.0; PITCH_HALF_FFT],
            mag_m: vec![0.0; PITCH_HALF_FFT],
            phase_l: vec![0.0; PITCH_HALF_FFT],
            phase_r: vec![0.0; PITCH_HALF_FFT],
            phase_m: vec![0.0; PITCH_HALF_FFT],
            prev_phase_m: vec![0.0; PITCH_HALF_FFT],
            prev_mag_m: vec![0.0; PITCH_HALF_FFT],
            synth_phase_m: vec![0.0; PITCH_HALF_FFT],
            next_synth_phase_m: vec![0.0; PITCH_HALF_FFT],

            env_l: vec![1.0; PITCH_HALF_FFT],
            env_r: vec![1.0; PITCH_HALF_FFT],
            fine_l: vec![0.0; PITCH_HALF_FFT],
            fine_r: vec![0.0; PITCH_HALF_FFT],

            out_mag_l: vec![0.0; PITCH_HALF_FFT],
            out_mag_r: vec![0.0; PITCH_HALF_FFT],
            out_phase_l: vec![0.0; PITCH_HALF_FFT],
            out_phase_r: vec![0.0; PITCH_HALF_FFT],
            bin_weight: vec![0.0; PITCH_HALF_FFT],

            peaks: Vec::with_capacity(256),
            avg_flux: 0.0,
            hop_count: 0,
        }
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        let total_semi = self.semitones + self.cents * 0.01;
        (total_semi.abs() > 1e-3 || self.formant.abs() > 1e-2) && self.wet > 1e-4
    }

    #[inline]
    pub fn latency_samples(&self) -> usize {
        if self.is_active() {
            PITCH_LATENCY_SAMPLES
        } else {
            0
        }
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.semitones = clamp(value, -24.0, 24.0),
            1 => self.cents = clamp(value, -100.0, 100.0),
            2 => self.formant = clamp(value, -12.0, 12.0),
            3 => self.time_ratio = clamp(value, 0.25, 4.0),
            4 => self.grain_ms = clamp(value, 15.0, 120.0),
            5 => self.wet = clamp(value, 0.0, 1.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.semitones,
            1 => self.cents,
            2 => self.formant,
            3 => self.time_ratio,
            4 => self.grain_ms,
            5 => self.wet,
            _ => 0.0,
        }
    }

    /// Compute smooth vocal-tract spectral envelope via 512-pt real-even log-magnitude cepstral liftering.
    fn compute_spectral_envelope(
        mags: &[f64],
        out_env: &mut [f64],
        cep_time: &mut [f64],
        cep_spec: &mut [Complex<f64>],
        lifter: &[f64],
        cep_r2c: &Arc<dyn RealToComplex<f64>>,
        cep_c2r: &Arc<dyn ComplexToReal<f64>>,
        r2c_scratch: &mut [Complex<f64>],
        c2r_scratch: &mut [Complex<f64>],
    ) {
        let inv_n = 1.0 / (CEP_FFT_SIZE as f64);

        // 4:1 decimated real-even log-magnitude spectrum (257 bins -> mirrored to 512)
        for j in 0..CEP_HALF_FFT {
            let k = (j * 4).min(PITCH_HALF_FFT - 1);
            cep_time[j] = (mags[k].max(1e-7)).ln();
        }
        for j in 1..(CEP_FFT_SIZE / 2) {
            cep_time[CEP_FFT_SIZE - j] = cep_time[j];
        }

        let _ = cep_r2c.process_with_scratch(cep_time, cep_spec, r2c_scratch);
        for q in 0..CEP_HALF_FFT {
            let w = lifter[q] * inv_n;
            cep_spec[q].re *= w;
            cep_spec[q].im = 0.0;
        }
        cep_spec[0].im = 0.0;
        cep_spec[CEP_HALF_FFT - 1].im = 0.0;
        let _ = cep_c2r.process_with_scratch(cep_spec, cep_time, c2r_scratch);

        // Exponentiate the 257 smooth envelope anchors and linearly interpolate across all 1025 bins
        for j in 0..CEP_HALF_FFT {
            cep_time[j] = clamp(cep_time[j], -16.0, 16.0).exp();
        }
        for j in 0..(CEP_HALF_FFT - 1) {
            let e0 = cep_time[j];
            let e1 = cep_time[j + 1];
            let d = (e1 - e0) * 0.25;
            let base = j * 4;
            out_env[base] = e0;
            out_env[base + 1] = e0 + d;
            out_env[base + 2] = e0 + d * 2.0;
            out_env[base + 3] = e0 + d * 3.0;
        }
        out_env[PITCH_HALF_FFT - 1] = cep_time[CEP_HALF_FFT - 1];
    }

    fn process_hop(&mut self, pitch_ratio: f64, formant_ratio: f64) {
        let n = PITCH_FFT_SIZE;
        let half = PITCH_HALF_FFT;
        let ring_mask = n - 1;
        let out_mask = self.out_ring_l.len() - 1;

        // 1. Windowed forward FFT for Left
        for i in 0..n {
            let idx = (self.in_pos + i) & ring_mask;
            self.time_buf[i] = self.in_ring_l[idx] * self.window[i];
        }
        let _ = self
            .r2c
            .process_with_scratch(&mut self.time_buf, &mut self.spec_l, &mut self.r2c_scratch);

        // 2. Windowed forward FFT for Right
        for i in 0..n {
            let idx = (self.in_pos + i) & ring_mask;
            self.time_buf[i] = self.in_ring_r[idx] * self.window[i];
        }
        let _ = self
            .r2c
            .process_with_scratch(&mut self.time_buf, &mut self.spec_r, &mut self.r2c_scratch);

        // 3. Polar analysis + stereo mid/dominant magnitude & phase + HFC transient flux
        let mut hfc_flux = 0.0_f64;
        for k in 0..half {
            let cl = self.spec_l[k];
            let cr = self.spec_r[k];
            let ml = (cl.re * cl.re + cl.im * cl.im).sqrt();
            let mr = (cr.re * cr.re + cr.im * cr.im).sqrt();
            let mm = (0.5 * (ml * ml + mr * mr)).sqrt();

            let pl = cl.im.atan2(cl.re);
            let pr = cr.im.atan2(cr.re);
            // Mid complex sum for dominant stereo phase; fall back to louder channel if anti-phase
            let sum_re = cl.re + cr.re;
            let sum_im = cl.im + cr.im;
            let pm = if sum_re * sum_re + sum_im * sum_im > 0.05 * (ml * ml + mr * mr) {
                sum_im.atan2(sum_re)
            } else if ml >= mr {
                pl
            } else {
                pr
            };

            self.mag_l[k] = ml;
            self.mag_r[k] = mr;
            self.mag_m[k] = mm;
            self.phase_l[k] = pl;
            self.phase_r[k] = pr;
            self.phase_m[k] = pm;

            if k >= 4 {
                let diff = (mm - self.prev_mag_m[k]).max(0.0);
                hfc_flux += diff * (k as f64) / (half as f64);
            }
        }

        let is_transient = self.hop_count > 2 && self.avg_flux > 1e-6 && hfc_flux > self.avg_flux * 3.2;
        self.avg_flux = if self.hop_count == 0 {
            hfc_flux
        } else {
            self.avg_flux * 0.85 + hfc_flux * 0.15
        };

        // 4. Cepstral spectral-envelope extraction (true formant separation, 512-pt real FFT)
        Self::compute_spectral_envelope(
            &self.mag_l,
            &mut self.env_l,
            &mut self.cep_time,
            &mut self.cep_spec,
            &self.lifter,
            &self.cep_r2c,
            &self.cep_c2r,
            &mut self.cep_r2c_scratch,
            &mut self.cep_c2r_scratch,
        );
        Self::compute_spectral_envelope(
            &self.mag_r,
            &mut self.env_r,
            &mut self.cep_time,
            &mut self.cep_spec,
            &self.lifter,
            &self.cep_r2c,
            &self.cep_c2r,
            &mut self.cep_r2c_scratch,
            &mut self.cep_c2r_scratch,
        );

        for k in 0..half {
            self.fine_l[k] = self.mag_l[k] / self.env_l[k].max(1e-7);
            self.fine_r[k] = self.mag_r[k] / self.env_r[k].max(1e-7);
        }

        // 5. Find local spectral peaks on dominant magnitude spectrum (Laroche & Dolson peak-locking)
        self.peaks.clear();
        for k in 2..(half - 2) {
            let m = self.mag_m[k];
            if m > 1e-7
                && m >= self.mag_m[k - 1]
                && m > self.mag_m[k + 1]
                && m >= self.mag_m[k - 2]
                && m >= self.mag_m[k + 2]
            {
                self.peaks.push(k);
            }
        }
        if self.peaks.is_empty() {
            self.peaks.push(1);
        }

        // 6. Peak-locked phase propagation & frequency-domain resampling
        self.out_mag_l.fill(0.0);
        self.out_mag_r.fill(0.0);
        self.out_phase_l.fill(0.0);
        self.out_phase_r.fill(0.0);
        self.bin_weight.fill(0.0);
        self.next_synth_phase_m.copy_from_slice(&self.synth_phase_m);

        let omega_step = TWO_PI / (n as f64);
        let hop_f = PITCH_HOP_SIZE as f64;
        let num_peaks = self.peaks.len();

        for pi in 0..num_peaks {
            let p = self.peaks[pi];
            let reg_start = if pi == 0 {
                1
            } else {
                (self.peaks[pi - 1] + p) / 2
            };
            let reg_end = if pi + 1 == num_peaks {
                half - 1
            } else {
                (p + self.peaks[pi + 1]) / 2
            };

            // Instantaneous frequency of peak p
            let expected = omega_step * (p as f64) * hop_f;
            let delta_phi = princarg(self.phase_m[p] - self.prev_phase_m[p] - expected);
            let true_freq = omega_step * (p as f64) + delta_phi / hop_f;

            let target_p_f = (p as f64) * pitch_ratio;
            let target_p = target_p_f.round() as usize;
            if target_p >= half {
                continue;
            }

            // Advance synthesis phase at shifted peak bin coherently (or reset cleanly on transients)
            let synth_peak_phase = if is_transient || self.hop_count == 0 {
                self.phase_m[p]
            } else {
                // Anchor to previous synthesis phase near target_p (smooth across pitch glides)
                princarg(self.synth_phase_m[target_p] + true_freq * pitch_ratio * hop_f)
            };
            self.next_synth_phase_m[target_p] = synth_peak_phase;

            // Phase rotation angle applied rigidly across this peak's entire region of influence
            let rotation = princarg(synth_peak_phase - self.phase_m[p]);

            for k in reg_start..=reg_end {
                let dst_f = (k as f64) * pitch_ratio;
                let dst = dst_f.round() as usize;
                if dst == 0 || dst >= half - 1 {
                    continue;
                }

                let w = self.mag_m[k] + 1e-9;
                let fl = self.fine_l[k];
                let fr = self.fine_r[k];

                // Locked mid phase + exact preserved stereo inter-channel phase difference
                let locked_m = princarg(self.phase_m[k] + rotation);
                let delta_l = princarg(self.phase_l[k] - self.phase_m[k]);
                let delta_r = princarg(self.phase_r[k] - self.phase_m[k]);
                let pl = princarg(locked_m + delta_l);
                let pr = princarg(locked_m + delta_r);

                // Dominant-energy bin assignment avoids vector-sum cancellation when shifting downward
                if w > self.bin_weight[dst] {
                    self.bin_weight[dst] = w;
                    self.out_phase_l[dst] = pl;
                    self.out_phase_r[dst] = pr;
                    self.next_synth_phase_m[dst] = locked_m;
                }
                self.out_mag_l[dst] += fl;
                self.out_mag_r[dst] += fr;
            }
        }

        // Fill empty target bins when pitch_ratio > 1.0 using nearest shifted excitation
        if pitch_ratio > 1.001 {
            let max_dst = (((half - 2) as f64 * pitch_ratio).min((half - 2) as f64)) as usize;
            for dst in 1..=max_dst {
                if self.bin_weight[dst] == 0.0 {
                    let src = ((dst as f64) / pitch_ratio).round() as usize;
                    if src > 0 && src < half - 1 {
                        self.out_mag_l[dst] = self.fine_l[src];
                        self.out_mag_r[dst] = self.fine_r[src];
                        let locked = self.next_synth_phase_m[dst.saturating_sub(1)];
                        let dl = princarg(self.phase_l[src] - self.phase_m[src]);
                        let dr = princarg(self.phase_r[src] - self.phase_m[src]);
                        self.out_phase_l[dst] = princarg(locked + dl);
                        self.out_phase_r[dst] = princarg(locked + dr);
                    }
                }
            }
        }

        // 7. Reapply independently warped vocal-tract spectral envelope E[k / formant_ratio]
        // (At formant = 0.0 -> formant_ratio = 1.0 -> preserves natural vocal formants at any pitch!)
        self.spec_l[0] = Complex::new(0.0, 0.0);
        self.spec_r[0] = Complex::new(0.0, 0.0);
        self.spec_l[half - 1] = Complex::new(0.0, 0.0);
        self.spec_r[half - 1] = Complex::new(0.0, 0.0);

        let env_gain_norm = if pitch_ratio < 1.0 { pitch_ratio.sqrt() } else { 1.0 };
        for k in 1..(half - 1) {
            let env_src = (k as f64) / formant_ratio;
            let el = Self::sample_env(&self.env_l, env_src);
            let er = Self::sample_env(&self.env_r, env_src);

            let ml = self.out_mag_l[k] * el * env_gain_norm;
            let mr = self.out_mag_r[k] * er * env_gain_norm;

            let (sl, cl) = self.out_phase_l[k].sin_cos();
            let (sr_s, cr) = self.out_phase_r[k].sin_cos();
            self.spec_l[k] = Complex::new(ml * cl, ml * sl);
            self.spec_r[k] = Complex::new(mr * cr, mr * sr_s);
        }

        // 8. Inverse real FFT + sqrt(Hann) synthesis window + overlap-add (exact COLA scale = 0.5 / N)
        let ola_scale = 0.5 / (n as f64);

        let _ = self
            .c2r
            .process_with_scratch(&mut self.spec_l, &mut self.time_buf, &mut self.c2r_scratch);
        for i in 0..n {
            let idx = (self.out_write + i) & out_mask;
            self.out_ring_l[idx] += self.time_buf[i] * self.window[i] * ola_scale;
        }

        let _ = self
            .c2r
            .process_with_scratch(&mut self.spec_r, &mut self.time_buf, &mut self.c2r_scratch);
        for i in 0..n {
            let idx = (self.out_write + i) & out_mask;
            self.out_ring_r[idx] += self.time_buf[i] * self.window[i] * ola_scale;
        }

        self.out_write = (self.out_write + PITCH_HOP_SIZE) & out_mask;
        self.prev_phase_m.copy_from_slice(&self.phase_m);
        self.prev_mag_m.copy_from_slice(&self.mag_m);
        self.synth_phase_m.copy_from_slice(&self.next_synth_phase_m);
        self.hop_count = self.hop_count.wrapping_add(1);
    }

    #[inline]
    fn sample_env(env: &[f64], pos: f64) -> f64 {
        let max_idx = (env.len() - 1) as f64;
        if pos <= 0.0 {
            return env[0];
        }
        if pos >= max_idx {
            return env[env.len() - 1];
        }
        let i0 = pos.floor() as usize;
        let frac = pos - (i0 as f64);
        env[i0] + (env[i0 + 1] - env[i0]) * frac
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, _ctx: &Context<'_>) {
        if !self.is_active() {
            return;
        }

        let n = frames.min(l.len()).min(r.len());
        let total_semi = self.semitones + self.cents * 0.01;
        let pitch_ratio = 2.0_f64.powf(total_semi / 12.0);
        let formant_ratio = 2.0_f64.powf(self.formant / 12.0);
        let wet = self.wet;
        let dry = 1.0 - wet;

        let in_mask = PITCH_FFT_SIZE - 1;
        let out_mask = self.out_ring_l.len() - 1;

        for i in 0..n {
            let dry_l = l[i];
            let dry_r = r[i];

            self.in_ring_l[self.in_pos] = dry_l;
            self.in_ring_r[self.in_pos] = dry_r;
            self.in_pos = (self.in_pos + 1) & in_mask;
            self.hop_fill += 1;

            if self.hop_fill >= PITCH_HOP_SIZE {
                self.hop_fill = 0;
                self.process_hop(pitch_ratio, formant_ratio);
            }

            let wl = self.out_ring_l[self.out_read];
            let wr = self.out_ring_r[self.out_read];
            self.out_ring_l[self.out_read] = 0.0;
            self.out_ring_r[self.out_read] = 0.0;
            self.out_read = (self.out_read + 1) & out_mask;

            l[i] = flush_denormal(dry_l * dry + wl * wet);
            r[i] = flush_denormal(dry_r * dry + wr * wet);
        }
    }

    pub fn release(&mut self) {
        self.in_ring_l.fill(0.0);
        self.in_ring_r.fill(0.0);
        self.out_ring_l.fill(0.0);
        self.out_ring_r.fill(0.0);
        self.prev_phase_m.fill(0.0);
        self.prev_mag_m.fill(0.0);
        self.synth_phase_m.fill(0.0);
        self.in_pos = 0;
        self.hop_fill = self.hop_stagger;
        self.out_read = 0;
        self.out_write = PITCH_LATENCY_SAMPLES - self.hop_stagger;
        self.avg_flux = 0.0;
        self.hop_count = 0;
    }
}
