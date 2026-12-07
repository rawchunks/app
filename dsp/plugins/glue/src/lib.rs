//! Bus Glue — Real MIT CLAP 1.2 C-ABI Stereo Lookahead VCA/Opto Bus Compressor (.wclap)
//! Reports exact 1.5 ms lookahead latency via `clap.latency` for end-to-end external PDC.

use clap_abi::{export_clap_plugin, ClapDsp, ClapPluginDescriptor, ParamSpec, CLAP_VERSION};
use core::f64::consts::PI;
use core::ffi::c_char;

const TWO_PI: f64 = 2.0 * PI;
const MAX_LA: usize = 512;

static ID: &[u8] = b"space.rawchunks.glue\0";
static NAME: &[u8] = b"Bus Glue\0";
static VENDOR: &[u8] = b"RawChunks Studio\0";
static URL: &[u8] = b"https://rawchunks.space\0";
static VERSION: &[u8] = b"1.0.0\0";
static DESC: &[u8] = b"1.5 ms lookahead stereo VCA/Opto bus compressor with sidechain HPF\0";
static FEAT_FX: &[u8] = b"audio-effect\0";
static FEAT_COMP: &[u8] = b"compressor\0";

struct SyncFeatures([*const c_char; 3]);
unsafe impl Sync for SyncFeatures {}

static FEATURES: SyncFeatures = SyncFeatures([
    FEAT_FX.as_ptr() as *const c_char,
    FEAT_COMP.as_ptr() as *const c_char,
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
    ParamSpec { id: 0, name: "Threshold dB", min: -40.0, max: 0.0, default: -14.0 },
    ParamSpec { id: 1, name: "Ratio", min: 1.5, max: 10.0, default: 4.0 },
    ParamSpec { id: 2, name: "Attack ms", min: 0.5, max: 50.0, default: 8.0 },
    ParamSpec { id: 3, name: "Release ms", min: 20.0, max: 600.0, default: 120.0 },
    ParamSpec { id: 4, name: "SC HPF Hz", min: 20.0, max: 300.0, default: 80.0 },
    ParamSpec { id: 5, name: "Mix", min: 0.0, max: 1.0, default: 1.0 },
];

pub struct BusGlue {
    sr: f64,
    thresh_db: f64,
    ratio: f64,
    attack_ms: f64,
    release_ms: f64,
    sc_hpf_hz: f64,
    mix: f64,

    la_l: [f64; MAX_LA],
    la_r: [f64; MAX_LA],
    la_pos: usize,
    la_samples: usize,

    sc_hp_x_l: f64,
    sc_hp_y_l: f64,
    sc_hp_x_r: f64,
    sc_hp_y_r: f64,
    env_db: f64,
    rms_sq: f64,
}

impl BusGlue {
    fn compute_la(sr: f64) -> usize {
        ((sr * 0.0015).round() as usize).clamp(16, MAX_LA - 4)
    }
}

impl ClapDsp for BusGlue {
    fn descriptor() -> &'static ClapPluginDescriptor {
        &DESCRIPTOR
    }

    fn params() -> &'static [ParamSpec] {
        PARAMS
    }

    fn new(sample_rate: f64) -> Self {
        let s = sample_rate.max(8000.0);
        Self {
            sr: s,
            thresh_db: -14.0,
            ratio: 4.0,
            attack_ms: 8.0,
            release_ms: 120.0,
            sc_hpf_hz: 80.0,
            mix: 1.0,
            la_l: [0.0; MAX_LA],
            la_r: [0.0; MAX_LA],
            la_pos: 0,
            la_samples: Self::compute_la(s),
            sc_hp_x_l: 0.0,
            sc_hp_y_l: 0.0,
            sc_hp_x_r: 0.0,
            sc_hp_y_r: 0.0,
            env_db: -96.0,
            rms_sq: 0.0,
        }
    }

    fn activate(&mut self, sample_rate: f64) {
        self.sr = sample_rate.max(8000.0);
        self.la_samples = Self::compute_la(self.sr);
        self.reset();
    }

    fn reset(&mut self) {
        self.la_l.fill(0.0);
        self.la_r.fill(0.0);
        self.la_pos = 0;
        self.sc_hp_x_l = 0.0;
        self.sc_hp_y_l = 0.0;
        self.sc_hp_x_r = 0.0;
        self.sc_hp_y_r = 0.0;
        self.env_db = -96.0;
        self.rms_sq = 0.0;
    }

    fn latency_samples(&self) -> u32 {
        self.la_samples as u32
    }

    fn set_param(&mut self, id: u32, value: f64) {
        match id {
            0 => self.thresh_db = value.clamp(-40.0, 0.0),
            1 => self.ratio = value.clamp(1.5, 10.0),
            2 => self.attack_ms = value.clamp(0.5, 50.0),
            3 => self.release_ms = value.clamp(20.0, 600.0),
            4 => self.sc_hpf_hz = value.clamp(20.0, 300.0),
            5 => self.mix = value.clamp(0.0, 1.0),
            _ => {}
        }
    }

    fn get_param(&self, id: u32) -> f64 {
        match id {
            0 => self.thresh_db,
            1 => self.ratio,
            2 => self.attack_ms,
            3 => self.release_ms,
            4 => self.sc_hpf_hz,
            5 => self.mix,
            _ => 0.0,
        }
    }

    fn process_stereo(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let n = in_l.len().min(in_r.len()).min(out_l.len()).min(out_r.len());
        let att_a = 1.0 - (-1.0 / (self.attack_ms * 0.001 * self.sr).max(1.0)).exp();
        let rel_a = 1.0 - (-1.0 / (self.release_ms * 0.001 * self.sr).max(1.0)).exp();
        let rms_a = 1.0 - (-1.0 / (0.006 * self.sr).max(1.0)).exp();
        let hp_rc = 1.0 / (TWO_PI * self.sc_hpf_hz);
        let hp_dt = 1.0 / self.sr;
        let hp_a = hp_rc / (hp_rc + hp_dt);

        let knee = 6.0;
        let half_knee = knee * 0.5;
        let slope = 1.0 - 1.0 / self.ratio;
        let makeup_db = (-self.thresh_db * slope * 0.25).clamp(0.0, 6.0);
        let makeup_lin = 10.0_f64.powf(makeup_db / 20.0);
        let wet = self.mix;
        let dry = 1.0 - wet;
        let mask = MAX_LA - 1;

        for i in 0..n {
            let xl = in_l[i] as f64;
            let xr = in_r[i] as f64;

            // Sidechain HPF (prevents sub-bass pumping)
            let hl = hp_a * (self.sc_hp_y_l + xl - self.sc_hp_x_l);
            self.sc_hp_x_l = xl;
            self.sc_hp_y_l = hl;
            let hr = hp_a * (self.sc_hp_y_r + xr - self.sc_hp_x_r);
            self.sc_hp_x_r = xr;
            self.sc_hp_y_r = hr;

            // Hybrid RMS + Peak stereo-linked detector
            let sq = 0.5 * (hl * hl + hr * hr);
            self.rms_sq += rms_a * (sq - self.rms_sq);
            let det_lin = (0.65 * self.rms_sq.sqrt() + 0.35 * hl.abs().max(hr.abs())).max(1e-7);
            let det_db = 20.0 * det_lin.log10();

            let coeff = if det_db > self.env_db { att_a } else { rel_a };
            self.env_db += coeff * (det_db - self.env_db);

            // Soft-knee gain reduction curve
            let over = self.env_db - self.thresh_db;
            let gr_db = if over <= -half_knee {
                0.0
            } else if over < half_knee {
                let x = over + half_knee;
                -slope * (x * x) / (2.0 * knee)
            } else {
                -slope * over
            };
            let g = 10.0_f64.powf(gr_db / 20.0) * makeup_lin;

            // Lookahead delay buffer (exact 1.5 ms alignment with detector)
            self.la_l[self.la_pos] = xl;
            self.la_r[self.la_pos] = xr;
            let rd = (self.la_pos + MAX_LA - self.la_samples) & mask;
            let dl = self.la_l[rd];
            let dr = self.la_r[rd];
            self.la_pos = (self.la_pos + 1) & mask;

            out_l[i] = (dl * dry + dl * g * wet) as f32;
            out_r[i] = (dr * dry + dr * g * wet) as f32;
        }
    }
}

export_clap_plugin!(BusGlue);
