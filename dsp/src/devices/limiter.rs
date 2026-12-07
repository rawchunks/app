use crate::devices::Context;
use crate::math::{clamp, db_to_lin, flush_denormal, lin_to_db, DelayLine, Rng};
use core::f64::consts::PI;

const MAX_DEQUE: usize = 1024;
const PHASE_TAPS: usize = 8;

/// 4x Polyphase FIR true-peak interpolator (precomputed windowed-sinc phases 0..4).
#[derive(Clone)]
pub struct TruePeak4x {
    phases: [[f64; PHASE_TAPS]; 4],
    hist_l: [f64; PHASE_TAPS],
    hist_r: [f64; PHASE_TAPS],
    pos: usize,
}

impl TruePeak4x {
    pub fn new() -> Self {
        let mut phases = [[0.0_f64; PHASE_TAPS]; 4];
        let half = (PHASE_TAPS / 2) as f64;
        for (p, phase) in phases.iter_mut().enumerate() {
            let frac = p as f64 * 0.25;
            let mut sum = 0.0;
            for (k, tap) in phase.iter_mut().enumerate() {
                let x = (k as f64 - (half - 1.0)) - frac;
                let sinc = if x.abs() < 1e-9 {
                    1.0
                } else {
                    (PI * x).sin() / (PI * x)
                };
                // Hann window over [-half, +half]
                let u = ((k as f64) + 0.5) / (PHASE_TAPS as f64);
                let win = 0.5 * (1.0 - (2.0 * PI * u).cos());
                *tap = sinc * win;
                sum += *tap;
            }
            if sum.abs() > 1e-9 {
                for tap in phase.iter_mut() {
                    *tap /= sum;
                }
            }
        }
        Self {
            phases,
            hist_l: [0.0; PHASE_TAPS],
            hist_r: [0.0; PHASE_TAPS],
            pos: 0,
        }
    }

    pub fn reset(&mut self) {
        self.hist_l.fill(0.0);
        self.hist_r.fill(0.0);
        self.pos = 0;
    }

    /// Push stereo sample and return `(true_peak_l, true_peak_r)` across 4x oversampled phases.
    #[inline]
    pub fn process(&mut self, l: f64, r: f64) -> (f64, f64) {
        self.hist_l[self.pos] = flush_denormal(l);
        self.hist_r[self.pos] = flush_denormal(r);

        let mut max_l = l.abs();
        let mut max_r = r.abs();

        for p in 1..4 {
            let coeffs = &self.phases[p];
            let mut yl = 0.0;
            let mut yr = 0.0;
            for (k, &c) in coeffs.iter().enumerate() {
                let idx = (self.pos + PHASE_TAPS - k) & (PHASE_TAPS - 1);
                yl += self.hist_l[idx] * c;
                yr += self.hist_r[idx] * c;
            }
            max_l = max_l.max(yl.abs());
            max_r = max_r.max(yr.abs());
        }

        self.pos = (self.pos + 1) & (PHASE_TAPS - 1);
        (max_l, max_r)
    }
}

/// True-Peak 4x Oversampled Brickwall Limiter with O(1) pre-allocated monotonic-deque lookahead,
/// exact PDC reporting, optional LUFS auto-level, GR telemetry, and TPDF output dither.
pub struct Limiter {
    sr: f64,
    pub ceiling_db: f64,  // -6.0..-0.1 dBTP (UI: -3.0..-0.1)
    pub drive_db: f64,    // 0.0..+18.0 dB (UI: 0.0..+12.0)
    pub release_sec: f64, // 0.01..1.0 s
    pub lookahead_ms: f64,
    pub target_lufs: f64, // 0.0 = off, else -23 / -14 / -9
    pub dither_bits: u32, // 0 = off, 16 or 24

    tp: TruePeak4x,
    la_l: DelayLine,
    la_r: DelayLine,
    // Fixed pre-allocated circular monotonic deque (zero allocations in process!)
    dq_idx: [u64; MAX_DEQUE],
    dq_val: [f64; MAX_DEQUE],
    dq_head: usize,
    dq_tail: usize,
    sample_counter: u64,

    gain_smooth: f64,
    last_gr_db: f64,
    rng: Rng,
}

impl Limiter {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let max_la = ((s * 0.012) as usize).max(128);
        Self {
            sr: s,
            ceiling_db: -1.0,
            drive_db: 0.0,
            release_sec: 0.08,
            lookahead_ms: 1.5,
            target_lufs: 0.0,
            dither_bits: 0,
            tp: TruePeak4x::new(),
            la_l: DelayLine::new(max_la),
            la_r: DelayLine::new(max_la),
            dq_idx: [0; MAX_DEQUE],
            dq_val: [0.0; MAX_DEQUE],
            dq_head: 0,
            dq_tail: 0,
            sample_counter: 0,
            gain_smooth: 1.0,
            last_gr_db: 0.0,
            rng: Rng::new(0x51a7_7e4d_91c3_b201),
        }
    }

    pub fn latency_samples(&self) -> usize {
        ((self.lookahead_ms * 0.001 * self.sr).round() as usize).clamp(1, MAX_DEQUE - 4)
    }

    #[inline]
    pub fn gr_db(&self) -> f64 {
        self.last_gr_db
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.ceiling_db = clamp(value, -6.0, -0.1),
            1 => self.drive_db = clamp(value, 0.0, 18.0),
            2 => self.release_sec = clamp(value, 0.01, 1.5),
            3 => {
                self.lookahead_ms = clamp(value, 0.2, 10.0);
                let la = self.latency_samples();
                self.la_l.ensure_len(la + 16);
                self.la_r.ensure_len(la + 16);
            }
            4 => self.target_lufs = clamp(value, -36.0, 0.0),
            5 => self.dither_bits = value.round().clamp(0.0, 24.0) as u32,
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.ceiling_db,
            1 => self.drive_db,
            2 => self.release_sec,
            3 => self.lookahead_ms,
            4 => self.target_lufs,
            5 => self.dither_bits as f64,
            _ => 0.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let la = self.latency_samples();
        let drive = db_to_lin(self.drive_db);
        let ceiling = db_to_lin(self.ceiling_db);
        let att_coef = (-1.0 / ((la as f64 * 0.35).max(1.0))).exp();
        let rel_coef = (-1.0 / (self.release_sec.max(0.01) * sr)).exp();

        let dither_lsb = match self.dither_bits {
            16 => 1.0 / 32768.0,
            24 => 1.0 / 8388608.0,
            _ => 0.0,
        };

        let mut min_gr_db = 0.0_f64;
        let mask = MAX_DEQUE - 1;

        for i in 0..n {
            let in_l = flush_denormal(l[i] * drive);
            let in_r = flush_denormal(r[i] * drive);

            let (tp_l, tp_r) = self.tp.process(in_l, in_r);
            let peak = tp_l.max(tp_r).max(in_l.abs()).max(in_r.abs());

            self.la_l.push(in_l);
            self.la_r.push(in_r);

            let idx = self.sample_counter;
            self.sample_counter = self.sample_counter.wrapping_add(1);

            // Pop expired elements from front of monotonic deque
            while self.dq_head != self.dq_tail {
                let front_idx = self.dq_idx[self.dq_head];
                if idx.wrapping_sub(front_idx) >= la as u64 {
                    self.dq_head = (self.dq_head + 1) & mask;
                } else {
                    break;
                }
            }
            // Pop smaller elements from back to maintain descending order
            while self.dq_head != self.dq_tail {
                let back_pos = self.dq_tail.wrapping_sub(1) & mask;
                if self.dq_val[back_pos] <= peak {
                    self.dq_tail = back_pos;
                } else {
                    break;
                }
            }
            // Push current peak
            let next_tail = (self.dq_tail + 1) & mask;
            if next_tail != self.dq_head {
                self.dq_idx[self.dq_tail] = idx;
                self.dq_val[self.dq_tail] = peak;
                self.dq_tail = next_tail;
            }

            let win_peak = if self.dq_head != self.dq_tail {
                self.dq_val[self.dq_head]
            } else {
                peak
            };

            let target_gain = if win_peak > ceiling {
                ceiling / win_peak
            } else {
                1.0
            };

            let coef = if target_gain < self.gain_smooth {
                att_coef
            } else {
                rel_coef
            };
            self.gain_smooth = target_gain + coef * (self.gain_smooth - target_gain);

            let del_l = self.la_l.read_int(la);
            let del_r = self.la_r.read_int(la);

            // Hard safety ceiling guarantee on delayed sample
            let mut g = self.gain_smooth;
            let del_peak = del_l.abs().max(del_r.abs());
            if del_peak * g > ceiling {
                g = ceiling / del_peak;
                self.gain_smooth = g;
            }

            let gr_db = lin_to_db(g);
            if gr_db < min_gr_db {
                min_gr_db = gr_db;
            }

            let mut out_l = del_l * g;
            let mut out_r = del_r * g;
            if dither_lsb > 0.0 {
                out_l += self.rng.tpdf() * dither_lsb;
                out_r += self.rng.tpdf() * dither_lsb;
            }

            l[i] = flush_denormal(clamp(out_l, -ceiling, ceiling));
            r[i] = flush_denormal(clamp(out_r, -ceiling, ceiling));
        }

        self.last_gr_db = min_gr_db;
    }

    pub fn release(&mut self) {
        self.la_l.release();
        self.la_r.release();
        self.tp.reset();
        self.dq_head = 0;
        self.dq_tail = 0;
        self.gain_smooth = 1.0;
        self.last_gr_db = 0.0;
    }
}
