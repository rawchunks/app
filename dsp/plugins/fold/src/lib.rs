//! Vector Fold — Real MIT CLAP 1.2 C-ABI West-Coast ADAA Wavefolder & Tilt Shaper (.wclap)
//! First-order Antiderivative Antialiasing (ADAA) sine wavefolder + symmetry bias + tilt EQ.

use clap_abi::{export_clap_plugin, ClapDsp, ClapPluginDescriptor, ParamSpec, CLAP_VERSION};
use core::f64::consts::PI;
use core::ffi::c_char;

const TWO_PI: f64 = 2.0 * PI;

static ID: &[u8] = b"space.rawchunks.fold\0";
static NAME: &[u8] = b"Vector Fold\0";
static VENDOR: &[u8] = b"RawChunks Studio\0";
static URL: &[u8] = b"https://rawchunks.space\0";
static VERSION: &[u8] = b"1.0.0\0";
static DESC: &[u8] = b"ADAA antialiased West-Coast sine wavefolder with symmetry & tilt EQ\0";
static FEAT_FX: &[u8] = b"audio-effect\0";
static FEAT_SHAPER: &[u8] = b"distortion\0";

struct SyncFeatures([*const c_char; 3]);
unsafe impl Sync for SyncFeatures {}

static FEATURES: SyncFeatures = SyncFeatures([
    FEAT_FX.as_ptr() as *const c_char,
    FEAT_SHAPER.as_ptr() as *const c_char,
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
    ParamSpec { id: 0, name: "Folds", min: 1.0, max: 6.0, default: 2.2 },
    ParamSpec { id: 1, name: "Symmetry", min: -1.0, max: 1.0, default: 0.0 },
    ParamSpec { id: 2, name: "Sub Blend", min: 0.0, max: 1.0, default: 0.15 },
    ParamSpec { id: 3, name: "Tilt dB", min: -9.0, max: 9.0, default: 0.0 },
    ParamSpec { id: 4, name: "Mix", min: 0.0, max: 1.0, default: 0.75 },
    ParamSpec { id: 5, name: "Output dB", min: -12.0, max: 12.0, default: 0.0 },
];

pub struct VectorFold {
    sr: f64,
    folds: f64,
    symmetry: f64,
    sub_blend: f64,
    tilt_db: f64,
    mix: f64,
    output_db: f64,

    prev_x_l: f64,
    prev_x_r: f64,
    prev_f_l: f64,
    prev_f_r: f64,
    tilt_lp_l: f64,
    tilt_lp_r: f64,
    sub_flip_l: f64,
    sub_flip_r: f64,
    sub_lp_l: f64,
    sub_lp_r: f64,
    dc_x_l: f64,
    dc_y_l: f64,
    dc_x_r: f64,
    dc_y_r: f64,
}

impl VectorFold {
    /// Antiderivative of sin(x) is -cos(x); first-order ADAA suppresses aliasing folds cleanly.
    #[inline]
    fn adaa_sin(x: f64, prev_x: &mut f64, prev_f: &mut f64) -> f64 {
        let fx = -x.cos();
        let dx = x - *prev_x;
        let out = if dx.abs() < 1e-5 {
            (0.5 * (x + *prev_x)).sin()
        } else {
            (fx - *prev_f) / dx
        };
        *prev_x = x;
        *prev_f = fx;
        out
    }
}

impl ClapDsp for VectorFold {
    fn descriptor() -> &'static ClapPluginDescriptor {
        &DESCRIPTOR
    }

    fn params() -> &'static [ParamSpec] {
        PARAMS
    }

    fn new(sample_rate: f64) -> Self {
        Self {
            sr: sample_rate.max(8000.0),
            folds: 2.2,
            symmetry: 0.0,
            sub_blend: 0.15,
            tilt_db: 0.0,
            mix: 0.75,
            output_db: 0.0,
            prev_x_l: 0.0,
            prev_x_r: 0.0,
            prev_f_l: -1.0,
            prev_f_r: -1.0,
            tilt_lp_l: 0.0,
            tilt_lp_r: 0.0,
            sub_flip_l: 1.0,
            sub_flip_r: 1.0,
            sub_lp_l: 0.0,
            sub_lp_r: 0.0,
            dc_x_l: 0.0,
            dc_y_l: 0.0,
            dc_x_r: 0.0,
            dc_y_r: 0.0,
        }
    }

    fn activate(&mut self, sample_rate: f64) {
        self.sr = sample_rate.max(8000.0);
        self.reset();
    }

    fn reset(&mut self) {
        self.prev_x_l = 0.0;
        self.prev_x_r = 0.0;
        self.prev_f_l = -1.0;
        self.prev_f_r = -1.0;
        self.tilt_lp_l = 0.0;
        self.tilt_lp_r = 0.0;
        self.sub_flip_l = 1.0;
        self.sub_flip_r = 1.0;
        self.sub_lp_l = 0.0;
        self.sub_lp_r = 0.0;
        self.dc_x_l = 0.0;
        self.dc_y_l = 0.0;
        self.dc_x_r = 0.0;
        self.dc_y_r = 0.0;
    }

    fn set_param(&mut self, id: u32, value: f64) {
        match id {
            0 => self.folds = value.clamp(1.0, 6.0),
            1 => self.symmetry = value.clamp(-1.0, 1.0),
            2 => self.sub_blend = value.clamp(0.0, 1.0),
            3 => self.tilt_db = value.clamp(-9.0, 9.0),
            4 => self.mix = value.clamp(0.0, 1.0),
            5 => self.output_db = value.clamp(-12.0, 12.0),
            _ => {}
        }
    }

    fn get_param(&self, id: u32) -> f64 {
        match id {
            0 => self.folds,
            1 => self.symmetry,
            2 => self.sub_blend,
            3 => self.tilt_db,
            4 => self.mix,
            5 => self.output_db,
            _ => 0.0,
        }
    }

    fn process_stereo(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let n = in_l.len().min(in_r.len()).min(out_l.len()).min(out_r.len());
        let gain = self.folds * PI * 0.5;
        let sym = self.symmetry * 0.85;
        let out_g = 10.0_f64.powf(self.output_db / 20.0);
        let tilt_a = 1.0 - (-TWO_PI * 1000.0 / self.sr).exp();
        let sub_a = 1.0 - (-TWO_PI * 240.0 / self.sr).exp();
        let hi_g = 10.0_f64.powf(self.tilt_db * 0.5 / 20.0);
        let lo_g = 10.0_f64.powf(-self.tilt_db * 0.5 / 20.0);
        let wet = self.mix;
        let dry = 1.0 - wet;

        for i in 0..n {
            let dl = in_l[i] as f64;
            let dr = in_r[i] as f64;

            if dl * self.prev_x_l < 0.0 && dl > 0.0 {
                self.sub_flip_l = -self.sub_flip_l;
            }
            if dr * self.prev_x_r < 0.0 && dr > 0.0 {
                self.sub_flip_r = -self.sub_flip_r;
            }
            self.sub_lp_l += sub_a * (dl.abs() * self.sub_flip_l - self.sub_lp_l);
            self.sub_lp_r += sub_a * (dr.abs() * self.sub_flip_r - self.sub_lp_r);

            let fl = Self::adaa_sin(dl * gain + sym, &mut self.prev_x_l, &mut self.prev_f_l);
            let fr = Self::adaa_sin(dr * gain + sym, &mut self.prev_x_r, &mut self.prev_f_r);

            // DC block removes symmetry shift DC component
            let cl = fl - self.dc_x_l + 0.996 * self.dc_y_l;
            self.dc_x_l = fl;
            self.dc_y_l = cl;
            let cr = fr - self.dc_x_r + 0.996 * self.dc_y_r;
            self.dc_x_r = fr;
            self.dc_y_r = cr;

            let wl_raw = cl * (1.0 - self.sub_blend * 0.35) + self.sub_lp_l * self.sub_blend * 0.6;
            let wr_raw = cr * (1.0 - self.sub_blend * 0.35) + self.sub_lp_r * self.sub_blend * 0.6;

            // Tilt EQ split around 1 kHz
            self.tilt_lp_l += tilt_a * (wl_raw - self.tilt_lp_l);
            self.tilt_lp_r += tilt_a * (wr_raw - self.tilt_lp_r);
            let wl = (self.tilt_lp_l * lo_g + (wl_raw - self.tilt_lp_l) * hi_g) * out_g;
            let wr = (self.tilt_lp_r * lo_g + (wr_raw - self.tilt_lp_r) * hi_g) * out_g;

            out_l[i] = (dl * dry + wl * wet) as f32;
            out_r[i] = (dr * dry + wr * wet) as f32;
        }
    }
}

export_clap_plugin!(VectorFold);
