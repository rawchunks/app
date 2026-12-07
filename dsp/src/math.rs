use core::f64::consts::PI;

pub const TWO_PI: f64 = 2.0 * PI;
pub const DENORMAL_FLOOR: f64 = 1e-24;
pub const MAX_BLOCK: usize = 1024;
pub const BRICKWALL_AMP: f64 = 7.943282347242816; // +18 dBFS

#[inline(always)]
pub fn flush_denormal(x: f64) -> f64 {
    if !x.is_finite() || x.abs() < DENORMAL_FLOOR {
        0.0
    } else {
        x
    }
}

#[inline(always)]
pub fn db_to_lin(db: f64) -> f64 {
    if db <= -120.0 {
        0.0
    } else {
        10.0_f64.powf(db * 0.05)
    }
}

#[inline(always)]
pub fn lin_to_db(lin: f64) -> f64 {
    let a = lin.abs();
    if a <= 1e-6 {
        -120.0
    } else {
        20.0 * a.log10()
    }
}

#[inline(always)]
pub fn clamp(x: f64, lo: f64, hi: f64) -> f64 {
    if x < lo {
        lo
    } else if x > hi {
        hi
    } else {
        x
    }
}

#[inline(always)]
pub fn soft_clip(x: f64) -> f64 {
    x.tanh()
}

/// Fast deterministic xorshift64* PRNG (zero host imports, real-time safe).
#[derive(Clone, Debug)]
pub struct Rng {
    state: u64,
}

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self {
            state: if seed == 0 { 0x9e3779b97f4a7c15 } else { seed },
        }
    }

    #[inline(always)]
    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.state = x;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    /// Uniform float in [-1.0, 1.0].
    #[inline(always)]
    pub fn next_bipolar(&mut self) -> f64 {
        let u = (self.next_u64() >> 11) as f64 * (1.0 / ((1u64 << 53) as f64));
        u * 2.0 - 1.0
    }

    /// Triangular PDF dither in [-1.0, 1.0].
    #[inline(always)]
    pub fn tpdf(&mut self) -> f64 {
        let a = (self.next_u64() >> 11) as f64 * (1.0 / ((1u64 << 53) as f64));
        let b = (self.next_u64() >> 11) as f64 * (1.0 / ((1u64 << 53) as f64));
        a - b
    }
}

/// 64-bit Zero-Delay Feedback State Variable Filter (Cytomic / Simper SVF).
#[derive(Clone, Copy, Debug)]
pub struct Svf {
    ic1eq: f64,
    ic2eq: f64,
    a1: f64,
    a2: f64,
    a3: f64,
    m0: f64,
    m1: f64,
    m2: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FilterKind {
    Bell = 0,
    LowShelf = 1,
    HighShelf = 2,
    HighPass = 3,
    LowPass = 4,
    Notch = 5,
    BandPass = 6,
}

impl FilterKind {
    pub fn from_u32(v: u32) -> Self {
        match v {
            0 => Self::Bell,
            1 => Self::LowShelf,
            2 => Self::HighShelf,
            3 => Self::HighPass,
            4 => Self::LowPass,
            5 => Self::Notch,
            6 => Self::BandPass,
            _ => Self::Bell,
        }
    }
}

impl Default for Svf {
    fn default() -> Self {
        Self::new()
    }
}

impl Svf {
    pub fn new() -> Self {
        Self {
            ic1eq: 0.0,
            ic2eq: 0.0,
            a1: 0.0,
            a2: 0.0,
            a3: 0.0,
            m0: 1.0,
            m1: 0.0,
            m2: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.ic1eq = 0.0;
        self.ic2eq = 0.0;
    }

    pub fn configure(&mut self, kind: FilterKind, freq: f64, q: f64, gain_db: f64, sr: f64) {
        let nyq = sr * 0.49;
        let fc = clamp(freq, 10.0, nyq);
        let q_safe = clamp(q, 0.1, 24.0);
        let g_base = (PI * fc / sr).tan();

        match kind {
            FilterKind::LowPass => {
                let k = 1.0 / q_safe;
                self.set_coeffs(g_base, k, 0.0, 0.0, 1.0);
            }
            FilterKind::HighPass => {
                let k = 1.0 / q_safe;
                self.set_coeffs(g_base, k, 1.0, -k, -1.0);
            }
            FilterKind::BandPass => {
                let k = 1.0 / q_safe;
                self.set_coeffs(g_base, k, 0.0, 1.0, 0.0);
            }
            FilterKind::Notch => {
                let k = 1.0 / q_safe;
                self.set_coeffs(g_base, k, 1.0, -k, 0.0);
            }
            FilterKind::Bell => {
                let a = 10.0_f64.powf(gain_db * 0.025);
                let k = 1.0 / (q_safe * a);
                self.set_coeffs(g_base, k, 1.0, k * (a * a - 1.0), 0.0);
            }
            FilterKind::LowShelf => {
                let a = 10.0_f64.powf(gain_db * 0.025);
                let g = g_base / a.sqrt();
                let k = 1.0 / q_safe;
                self.set_coeffs(g, k, 1.0, k * (a - 1.0), a * a - 1.0);
            }
            FilterKind::HighShelf => {
                let a = 10.0_f64.powf(gain_db * 0.025);
                let g = g_base * a.sqrt();
                let k = 1.0 / q_safe;
                self.set_coeffs(g, k, a * a, k * (1.0 - a) * a, 1.0 - a * a);
            }
        }
    }

    #[inline(always)]
    fn set_coeffs(&mut self, g: f64, k: f64, m0: f64, m1: f64, m2: f64) {
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;
        self.a1 = a1;
        self.a2 = a2;
        self.a3 = a3;
        self.m0 = m0;
        self.m1 = m1;
        self.m2 = m2;
    }

    #[inline(always)]
    pub fn process(&mut self, v0: f64) -> f64 {
        let v3 = v0 - self.ic2eq;
        let v1 = self.a1 * self.ic1eq + self.a2 * v3;
        let v2 = self.ic2eq + self.a2 * self.ic1eq + self.a3 * v3;
        self.ic1eq = flush_denormal(2.0 * v1 - self.ic1eq);
        self.ic2eq = flush_denormal(2.0 * v2 - self.ic2eq);
        self.m0 * v0 + self.m1 * v1 + self.m2 * v2
    }

    /// Exact analytical magnitude response of the configured SVF at `freq_hz`.
    pub fn magnitude_at(kind: FilterKind, freq: f64, q: f64, gain_db: f64, sr: f64, eval_hz: f64) -> f64 {
        let nyq = sr * 0.49;
        let fc = clamp(freq, 10.0, nyq);
        let q_safe = clamp(q, 0.1, 24.0);
        let g_base = (PI * fc / sr).tan();
        let w = (PI * clamp(eval_hz, 5.0, nyq) / sr).tan();

        let (g, k, m0, m1, m2) = match kind {
            FilterKind::LowPass => (g_base, 1.0 / q_safe, 0.0, 0.0, 1.0),
            FilterKind::HighPass => {
                let k = 1.0 / q_safe;
                (g_base, k, 1.0, -k, -1.0)
            }
            FilterKind::BandPass => (g_base, 1.0 / q_safe, 0.0, 1.0, 0.0),
            FilterKind::Notch => {
                let k = 1.0 / q_safe;
                (g_base, k, 1.0, -k, 0.0)
            }
            FilterKind::Bell => {
                let a = 10.0_f64.powf(gain_db * 0.025);
                let k = 1.0 / (q_safe * a);
                (g_base, k, 1.0, k * (a * a - 1.0), 0.0)
            }
            FilterKind::LowShelf => {
                let a = 10.0_f64.powf(gain_db * 0.025);
                let g = g_base / a.sqrt();
                let k = 1.0 / q_safe;
                (g, k, 1.0, k * (a - 1.0), a * a - 1.0)
            }
            FilterKind::HighShelf => {
                let a = 10.0_f64.powf(gain_db * 0.025);
                let g = g_base * a.sqrt();
                let k = 1.0 / q_safe;
                (g, k, a * a, k * (1.0 - a) * a, 1.0 - a * a)
            }
        };

        // Analog prototype transfer function via bilinear pre-warped s = j * (w / g)
        let r = w / g.max(1e-9);
        let r2 = r * r;
        // H(s) = m0 + (m1*s + m2) / (s^2 + k*s + 1)
        // Denominator: (1 - r^2) + j*(k*r)
        // Numerator: (m0*(1 - r^2) + m2) + j*((m0*k + m1)*r)
        let den_re = 1.0 - r2;
        let den_im = k * r;
        let num_re = m0 * den_re + m2;
        let num_im = (m0 * k + m1) * r;
        let num_sq = num_re * num_re + num_im * num_im;
        let den_sq = (den_re * den_re + den_im * den_im).max(1e-18);
        (num_sq / den_sq).sqrt()
    }
}

/// 64-bit Direct Form II Transposed Biquad (used for ITU-R BS.1770 K-weighting & DC blocking).
#[derive(Clone, Copy, Debug)]
pub struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl Default for Biquad {
    fn default() -> Self {
        Self::identity()
    }
}

impl Biquad {
    pub fn identity() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    pub fn from_coeffs(b0: f64, b1: f64, b2: f64, a1: f64, a2: f64) -> Self {
        Self {
            b0,
            b1,
            b2,
            a1,
            a2,
            z1: 0.0,
            z2: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }

    #[inline(always)]
    pub fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = flush_denormal(self.b1 * x - self.a1 * y + self.z2);
        self.z2 = flush_denormal(self.b2 * x - self.a2 * y);
        y
    }
}

/// 10 Hz first-order DC blocker for safety watchdog & saturators.
#[derive(Clone, Copy, Debug)]
pub struct DcBlocker {
    r: f64,
    x1: f64,
    y1: f64,
}

impl DcBlocker {
    pub fn new(sr: f64) -> Self {
        let r = (-TWO_PI * 10.0 / sr.max(8000.0)).exp();
        Self { r, x1: 0.0, y1: 0.0 }
    }

    pub fn set_sample_rate(&mut self, sr: f64) {
        self.r = (-TWO_PI * 10.0 / sr.max(8000.0)).exp();
    }

    pub fn reset(&mut self) {
        self.x1 = 0.0;
        self.y1 = 0.0;
    }

    #[inline(always)]
    pub fn process(&mut self, x: f64) -> f64 {
        let clean = flush_denormal(x);
        let y = clean - self.x1 + self.r * self.y1;
        self.x1 = clean;
        self.y1 = flush_denormal(y);
        self.y1
    }
}

/// Cubic Hermite interpolation on 4 samples.
#[inline(always)]
pub fn hermite(y0: f64, y1: f64, y2: f64, y3: f64, t: f64) -> f64 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

/// Fractional-delay circular buffer in f64 (Hermite interpolated).
#[derive(Clone, Debug)]
pub struct DelayLine {
    buf: Vec<f64>,
    write: usize,
}

impl DelayLine {
    pub fn new(max_samples: usize) -> Self {
        let len = max_samples.max(8).next_power_of_two();
        Self {
            buf: vec![0.0; len],
            write: 0,
        }
    }

    pub fn clear(&mut self) {
        self.buf.fill(0.0);
        self.write = 0;
    }

    pub fn release(&mut self) {
        self.buf.clear();
        self.buf.shrink_to_fit();
        self.write = 0;
    }

    pub fn ensure_len(&mut self, max_samples: usize) {
        let needed = max_samples.max(8).next_power_of_two();
        if self.buf.len() < needed {
            self.buf.resize(needed, 0.0);
            self.buf.fill(0.0);
            self.write = 0;
        }
    }

    #[inline(always)]
    pub fn push(&mut self, sample: f64) {
        let mask = self.buf.len() - 1;
        self.buf[self.write] = flush_denormal(sample);
        self.write = (self.write + 1) & mask;
    }

    #[inline(always)]
    pub fn read_int(&self, delay_samples: usize) -> f64 {
        let len = self.buf.len();
        let mask = len - 1;
        let d = delay_samples.min(len - 1);
        let idx = self.write.wrapping_sub(d + 1) & mask;
        self.buf[idx]
    }

    #[inline(always)]
    pub fn read_frac(&self, delay_samples: f64) -> f64 {
        let len = self.buf.len();
        let mask = len - 1;
        let d = clamp(delay_samples, 1.0, (len - 4) as f64);
        let int_d = d.floor() as usize;
        let frac = d - int_d as f64;
        let i1 = self.write.wrapping_sub(int_d + 1) & mask;
        let i0 = (i1 + 1) & mask;
        let i2 = i1.wrapping_sub(1) & mask;
        let i3 = i1.wrapping_sub(2) & mask;
        hermite(self.buf[i0], self.buf[i1], self.buf[i2], self.buf[i3], frac)
    }
}

/// Convert beat division index (0..15) to delay time in seconds for a given BPM.
pub fn division_to_sec(div_idx: usize, bpm: f64) -> f64 {
    let beat = 60.0 / bpm.max(20.0);
    let mult = match div_idx {
        0 => 1.0 / 24.0,  // 1/64T
        1 => 1.0 / 8.0,   // 1/32
        2 => 1.0 / 6.0,   // 1/16T
        3 => 0.25,        // 1/16
        4 => 1.0 / 3.0,   // 1/8T
        5 => 0.375,       // 1/16D
        6 => 0.5,         // 1/8
        7 => 2.0 / 3.0,   // 1/4T
        8 => 0.75,        // 1/8D
        9 => 1.0,         // 1/4
        10 => 4.0 / 3.0,  // 1/2T
        11 => 1.5,        // 1/4D
        12 => 2.0,        // 1/2
        13 => 4.0,        // 1/1
        14 => 8.0,        // 2/1
        _ => 16.0,        // 4/1
    };
    beat * mult
}

/// SIMD128-accelerated stereo accumulate: dst += src * gain (64-bit f64x2 on wasm32).
#[inline]
pub fn mix_add_scaled(dst: &mut [f64], src: &[f64], gain: f64, frames: usize) {
    let n = frames.min(dst.len()).min(src.len());
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        let vg = f64x2_splat(gain);
        let mut i = 0;
        while i + 2 <= n {
            unsafe {
                let vd = v128_load(dst.as_ptr().add(i) as *const v128);
                let vs = v128_load(src.as_ptr().add(i) as *const v128);
                let res = f64x2_add(vd, f64x2_mul(vs, vg));
                v128_store(dst.as_mut_ptr().add(i) as *mut v128, res);
            }
            i += 2;
        }
        while i < n {
            dst[i] += src[i] * gain;
            i += 1;
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        for i in 0..n {
            dst[i] += src[i] * gain;
        }
    }
}

/// SIMD128-accelerated f64 -> f32 output quantization with denormal flush.
#[inline]
pub fn quantize_f64_to_f32(src: &[f64], dst: &mut [f32], frames: usize) {
    let n = frames.min(src.len()).min(dst.len());
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        let mut i = 0;
        while i + 2 <= n {
            let a = flush_denormal(src[i]);
            let b = flush_denormal(src[i + 1]);
            let v64 = f64x2(a, b);
            let v32 = f32x4_demote_f64x2_zero(v64);
            dst[i] = f32x4_extract_lane::<0>(v32);
            dst[i + 1] = f32x4_extract_lane::<1>(v32);
            i += 2;
        }
        while i < n {
            dst[i] = flush_denormal(src[i]) as f32;
            i += 1;
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        for i in 0..n {
            dst[i] = flush_denormal(src[i]) as f32;
        }
    }
}

/// SIMD128-accelerated f64 dot product (used in Linear-Phase FIR convolution).
#[inline]
pub fn dot_f64(a: &[f64], b: &[f64]) -> f64 {
    let n = a.len().min(b.len());
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        let mut acc = f64x2_splat(0.0);
        let mut i = 0;
        while i + 2 <= n {
            unsafe {
                let va = v128_load(a.as_ptr().add(i) as *const v128);
                let vb = v128_load(b.as_ptr().add(i) as *const v128);
                acc = f64x2_add(acc, f64x2_mul(va, vb));
            }
            i += 2;
        }
        let mut sum = f64x2_extract_lane::<0>(acc) + f64x2_extract_lane::<1>(acc);
        while i < n {
            sum += a[i] * b[i];
            i += 1;
        }
        sum
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        let mut sum = 0.0;
        for i in 0..n {
            sum += a[i] * b[i];
        }
        sum
    }
}
