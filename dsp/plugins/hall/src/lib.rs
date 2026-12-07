//! Velvet Hall — Real MIT CLAP 1.2 C-ABI 16-Channel Hadamard FDN Concert Reverb (.wclap)

use clap_abi::{export_clap_plugin, ClapDsp, ClapPluginDescriptor, ParamSpec, CLAP_VERSION};
use core::f64::consts::PI;
use core::ffi::c_char;

const TWO_PI: f64 = 2.0 * PI;
const NUM_LINES: usize = 16;
const MAX_LINE_LEN: usize = 16384;
const MAX_PRE_LEN: usize = 8192;

// 16 mutually prime base delay lengths (at 48 kHz) for smooth dense modal diffusion
const BASE_DELAYS: [usize; NUM_LINES] = [
    631, 743, 859, 983, 1117, 1277, 1433, 1597,
    1777, 1949, 2131, 2333, 2543, 2767, 2999, 3253,
];

static ID: &[u8] = b"space.rawchunks.hall\0";
static NAME: &[u8] = b"Velvet Hall\0";
static VENDOR: &[u8] = b"RawChunks Studio\0";
static URL: &[u8] = b"https://rawchunks.space\0";
static VERSION: &[u8] = b"1.0.0\0";
static DESC: &[u8] = b"16-channel orthonormal Hadamard FDN concert hall reverb\0";
static FEAT_FX: &[u8] = b"audio-effect\0";
static FEAT_REV: &[u8] = b"reverb\0";

struct SyncFeatures([*const c_char; 3]);
unsafe impl Sync for SyncFeatures {}

static FEATURES: SyncFeatures = SyncFeatures([
    FEAT_FX.as_ptr() as *const c_char,
    FEAT_REV.as_ptr() as *const c_char,
    core::ptr::null(),
]);

static DESCRIPTOR: ClapPluginDescriptor = ClapPluginDescriptor {
    clap_version: CLAP_VERSION,
    id: ID.as_ptr() as *const c_char,
    name: NAME.as_ptr() as *const c_char,
    vendor: VENDOR.as_ptr() as *const c_char,
    url: URL.as_ptr() as *const c_char,
    manual_url: URL.as_ptr() as *const c_char,
    support_url: URL.as_ptr() as *const c_char,
    version: VERSION.as_ptr() as *const c_char,
    description: DESC.as_ptr() as *const c_char,
    features: FEATURES.0.as_ptr(),
};

static PARAMS: &[ParamSpec] = &[
    ParamSpec { id: 0, name: "Decay s", min: 0.3, max: 10.0, default: 2.8 },
    ParamSpec { id: 1, name: "Size", min: 0.4, max: 1.6, default: 1.0 },
    ParamSpec { id: 2, name: "Damp Hz", min: 1200.0, max: 16000.0, default: 6800.0 },
    ParamSpec { id: 3, name: "Pre-Delay ms", min: 0.0, max: 120.0, default: 18.0 },
    ParamSpec { id: 4, name: "Mod", min: 0.0, max: 1.0, default: 0.25 },
    ParamSpec { id: 5, name: "Mix", min: 0.0, max: 1.0, default: 0.35 },
];

/// Fast orthonormal 16x16 Sylvester-Hadamard transform (exact energy conservation, scale = 1/4).
#[inline]
fn hadamard16(x: &mut [f64; NUM_LINES]) {
    let mut step = 1;
    while step < NUM_LINES {
        let mut i = 0;
        while i < NUM_LINES {
            for j in 0..step {
                let a = x[i + j];
                let b = x[i + j + step];
                x[i + j] = a + b;
                x[i + j + step] = a - b;
            }
            i += step * 2;
        }
        step *= 2;
    }
    for v in x.iter_mut() {
        *v *= 0.25; // 1 / sqrt(16)
    }
}

pub struct VelvetHall {
    sr: f64,
    decay_s: f64,
    size: f64,
    damp_hz: f64,
    pre_ms: f64,
    mod_depth: f64,
    mix: f64,

    lines: Vec<f64>,
    write_pos: [usize; NUM_LINES],
    damp_state: [f64; NUM_LINES],
    pre_l: Vec<f64>,
    pre_r: Vec<f64>,
    pre_pos: usize,
    lfo_phase: f64,
}

impl ClapDsp for VelvetHall {
    fn descriptor() -> &'static ClapPluginDescriptor {
        &DESCRIPTOR
    }

    fn params() -> &'static [ParamSpec] {
        PARAMS
    }

    fn new(sample_rate: f64) -> Self {
        Self {
            sr: sample_rate.max(8000.0),
            decay_s: 2.8,
            size: 1.0,
            damp_hz: 6800.0,
            pre_ms: 18.0,
            mod_depth: 0.25,
            mix: 0.35,
            lines: vec![0.0; NUM_LINES * MAX_LINE_LEN],
            write_pos: [0; NUM_LINES],
            damp_state: [0.0; NUM_LINES],
            pre_l: vec![0.0; MAX_PRE_LEN],
            pre_r: vec![0.0; MAX_PRE_LEN],
            pre_pos: 0,
            lfo_phase: 0.0,
        }
    }

    fn activate(&mut self, sample_rate: f64) {
        self.sr = sample_rate.max(8000.0);
        self.reset();
    }

    fn reset(&mut self) {
        self.lines.fill(0.0);
        self.write_pos = [0; NUM_LINES];
        self.damp_state = [0.0; NUM_LINES];
        self.pre_l.fill(0.0);
        self.pre_r.fill(0.0);
        self.pre_pos = 0;
        self.lfo_phase = 0.0;
    }

    fn set_param(&mut self, id: u32, value: f64) {
        match id {
            0 => self.decay_s = value.clamp(0.3, 10.0),
            1 => self.size = value.clamp(0.4, 1.6),
            2 => self.damp_hz = value.clamp(1200.0, 16000.0),
            3 => self.pre_ms = value.clamp(0.0, 120.0),
            4 => self.mod_depth = value.clamp(0.0, 1.0),
            5 => self.mix = value.clamp(0.0, 1.0),
            _ => {}
        }
    }

    fn get_param(&self, id: u32) -> f64 {
        match id {
            0 => self.decay_s,
            1 => self.size,
            2 => self.damp_hz,
            3 => self.pre_ms,
            4 => self.mod_depth,
            5 => self.mix,
            _ => 0.0,
        }
    }

    fn process_stereo(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let n = in_l.len().min(in_r.len()).min(out_l.len()).min(out_r.len());
        let sr_scale = self.sr / 48000.0;
        let damp_a = 1.0 - (-TWO_PI * self.damp_hz / self.sr).exp();
        let pre_samps = ((self.pre_ms * 0.001 * self.sr).round() as usize).min(MAX_PRE_LEN - 2);
        let lfo_inc = TWO_PI * 0.65 / self.sr;
        let wet = self.mix;
        let dry = 1.0 - wet;

        let mut delays = [0.0_f64; NUM_LINES];
        let mut gains = [0.0_f64; NUM_LINES];
        for k in 0..NUM_LINES {
            let d = (BASE_DELAYS[k] as f64 * sr_scale * self.size).clamp(64.0, (MAX_LINE_LEN - 64) as f64);
            delays[k] = d;
            // Exact RT60 feedback gain per delay line: g = 10^(-3 * d / (sr * rt60))
            gains[k] = 10.0_f64.powf((-3.0 * d) / (self.sr * self.decay_s)).clamp(0.0, 0.992);
        }

        let mask = MAX_LINE_LEN - 1;
        let pre_mask = MAX_PRE_LEN - 1;

        for i in 0..n {
            let dl = in_l[i] as f64;
            let dr = in_r[i] as f64;

            self.pre_l[self.pre_pos] = dl;
            self.pre_r[self.pre_pos] = dr;
            let pre_idx = (self.pre_pos + MAX_PRE_LEN - pre_samps) & pre_mask;
            let pl = self.pre_l[pre_idx];
            let pr = self.pre_r[pre_idx];
            self.pre_pos = (self.pre_pos + 1) & pre_mask;

            self.lfo_phase = (self.lfo_phase + lfo_inc) % TWO_PI;

            let mut taps = [0.0_f64; NUM_LINES];
            for k in 0..NUM_LINES {
                let base_off = k * MAX_LINE_LEN;
                let mod_off = self.mod_depth * 6.5 * (self.lfo_phase + (k as f64) * 0.3927).sin();
                let d = (delays[k] + mod_off).clamp(16.0, (MAX_LINE_LEN - 8) as f64);
                let rf = (self.write_pos[k] as f64 - d).rem_euclid(MAX_LINE_LEN as f64);
                let i0 = rf.floor() as usize & mask;
                let i1 = (i0 + 1) & mask;
                let frac = rf - rf.floor();
                let raw = self.lines[base_off + i0] + (self.lines[base_off + i1] - self.lines[base_off + i0]) * frac;
                // Per-line HF damping lowpass
                self.damp_state[k] += damp_a * (raw - self.damp_state[k]);
                taps[k] = self.damp_state[k] * gains[k];
            }

            let mut fb = taps;
            hadamard16(&mut fb);

            let mut wl = 0.0;
            let mut wr = 0.0;
            for k in 0..NUM_LINES {
                let sign = if (k & 2) == 0 { 1.0 } else { -1.0 };
                let inj = if (k & 1) == 0 { pl } else { pr } * 0.25 * sign;
                let base_off = k * MAX_LINE_LEN;
                self.lines[base_off + self.write_pos[k]] = fb[k] + inj;
                self.write_pos[k] = (self.write_pos[k] + 1) & mask;
                if (k & 1) == 0 {
                    wl += taps[k] * sign;
                } else {
                    wr += taps[k] * sign;
                }
            }
            wl *= 0.36;
            wr *= 0.36;

            out_l[i] = (dl * dry + wl * wet) as f32;
            out_r[i] = (dr * dry + wr * wet) as f32;
        }
    }
}

export_clap_plugin!(VelvetHall);
