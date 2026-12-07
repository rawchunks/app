//! Tape Forge — Real MIT CLAP 1.2 C-ABI Magnetic Hysteresis Tape Saturator (.wclap)
//! 2x oversampled magnetic hysteresis curve, asymmetric bias, head-bump low shelf,
//! tape HF rolloff, and wow/flutter fractional modulated delay.

use clap_abi::{export_clap_plugin, ClapDsp, ClapPluginDescriptor, ParamSpec, CLAP_VERSION};
use core::f64::consts::PI;
use core::ffi::c_char;

const TWO_PI: f64 = 2.0 * PI;

static ID: &[u8] = b"space.rawchunks.tape\0";
static NAME: &[u8] = b"Tape Forge\0";
static VENDOR: &[u8] = b"RawChunks Studio\0";
static URL: &[u8] = b"https://rawchunks.space\0";
static VERSION: &[u8] = b"1.0.0\0";
static DESC: &[u8] = b"2x oversampled magnetic hysteresis tape saturator with head bump & flutter\0";
static FEAT_FX: &[u8] = b"audio-effect\0";
static FEAT_SAT: &[u8] = b"distortion\0";

struct SyncFeatures([*const c_char; 3]);
unsafe impl Sync for SyncFeatures {}

static FEATURES: SyncFeatures = SyncFeatures([
    FEAT_FX.as_ptr() as *const c_char,
    FEAT_SAT.as_ptr() as *const c_char,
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
    ParamSpec { id: 0, name: "Drive", min: 0.0, max: 1.0, default: 0.35 },
    ParamSpec { id: 1, name: "Bias", min: -1.0, max: 1.0, default: 0.15 },
    ParamSpec { id: 2, name: "Tone Hz", min: 1200.0, max: 18000.0, default: 11500.0 },
    ParamSpec { id: 3, name: "Flutter", min: 0.0, max: 1.0, default: 0.12 },
    ParamSpec { id: 4, name: "Mix", min: 0.0, max: 1.0, default: 1.0 },
    ParamSpec { id: 5, name: "Output dB", min: -12.0, max: 12.0, default: 0.0 },
];

pub struct TapeForge {
    sr: f64,
    drive: f64,
    bias: f64,
    tone_hz: f64,
    flutter: f64,
    mix: f64,
    output_db: f64,

    // Hysteresis magnetization state & tone/head-bump state
    mag_l: f64,
    mag_r: f64,
    prev_in_l: f64,
    prev_in_r: f64,
    lp_l: f64,
    lp_r: f64,
    bump_l: f64,
    bump_r: f64,
    dc_x_l: f64,
    dc_y_l: f64,
    dc_x_r: f64,
    dc_y_r: f64,

    // Modulated wow/flutter delay ring (512 samples)
    delay_l: [f64; 512],
    delay_r: [f64; 512],
    write_pos: usize,
    lfo_wow: f64,
    lfo_flut: f64,
}

impl TapeForge {
    #[inline]
    fn hyst_step(x: f64, m: &mut f64, drive_g: f64, bias_off: f64, alpha: f64) -> f64 {
        let h = x * drive_g + bias_off + alpha * (*m);
        let anhyst = h.tanh();
        // Smooth magnetic lag (Jiles-Atherton irreversible magnetization relaxation)
        *m += 0.42 * (anhyst - *m);
        *m
    }
}

impl ClapDsp for TapeForge {
    fn descriptor() -> &'static ClapPluginDescriptor {
        &DESCRIPTOR
    }

    fn params() -> &'static [ParamSpec] {
        PARAMS
    }

    fn new(sample_rate: f64) -> Self {
        Self {
            sr: sample_rate.max(8000.0),
            drive: 0.35,
            bias: 0.15,
            tone_hz: 11500.0,
            flutter: 0.12,
            mix: 1.0,
            output_db: 0.0,
            mag_l: 0.0,
            mag_r: 0.0,
            prev_in_l: 0.0,
            prev_in_r: 0.0,
            lp_l: 0.0,
            lp_r: 0.0,
            bump_l: 0.0,
            bump_r: 0.0,
            dc_x_l: 0.0,
            dc_y_l: 0.0,
            dc_x_r: 0.0,
            dc_y_r: 0.0,
            delay_l: [0.0; 512],
            delay_r: [0.0; 512],
            write_pos: 0,
            lfo_wow: 0.0,
            lfo_flut: 0.0,
        }
    }

    fn activate(&mut self, sample_rate: f64) {
        self.sr = sample_rate.max(8000.0);
        self.reset();
    }

    fn reset(&mut self) {
        self.mag_l = 0.0;
        self.mag_r = 0.0;
        self.prev_in_l = 0.0;
        self.prev_in_r = 0.0;
        self.lp_l = 0.0;
        self.lp_r = 0.0;
        self.bump_l = 0.0;
        self.bump_r = 0.0;
        self.dc_x_l = 0.0;
        self.dc_y_l = 0.0;
        self.dc_x_r = 0.0;
        self.dc_y_r = 0.0;
        self.delay_l.fill(0.0);
        self.delay_r.fill(0.0);
        self.write_pos = 0;
    }

    fn set_param(&mut self, id: u32, value: f64) {
        match id {
            0 => self.drive = value.clamp(0.0, 1.0),
            1 => self.bias = value.clamp(-1.0, 1.0),
            2 => self.tone_hz = value.clamp(1200.0, 18000.0),
            3 => self.flutter = value.clamp(0.0, 1.0),
            4 => self.mix = value.clamp(0.0, 1.0),
            5 => self.output_db = value.clamp(-12.0, 12.0),
            _ => {}
        }
    }

    fn get_param(&self, id: u32) -> f64 {
        match id {
            0 => self.drive,
            1 => self.bias,
            2 => self.tone_hz,
            3 => self.flutter,
            4 => self.mix,
            5 => self.output_db,
            _ => 0.0,
        }
    }

    fn process_stereo(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let n = in_l.len().min(in_r.len()).min(out_l.len()).min(out_r.len());
        let drive_g = 1.0 + self.drive * 6.5;
        let norm_g = 1.0 / (1.0 + self.drive * 2.2);
        let bias_off = self.bias * 0.22;
        let hyst_alpha = 0.14 + self.drive * 0.18;
        let out_g = 10.0_f64.powf(self.output_db / 20.0);
        let lp_a = 1.0 - (-TWO_PI * self.tone_hz / self.sr).exp();
        let bump_a = 1.0 - (-TWO_PI * 95.0 / self.sr).exp();
        let wow_inc = TWO_PI * 0.55 / self.sr;
        let flut_inc = TWO_PI * 6.4 / self.sr;
        let wet = self.mix;
        let dry = 1.0 - wet;

        for i in 0..n {
            let dl = in_l[i] as f64;
            let dr = in_r[i] as f64;

            // Gentle head-bump pre-emphasis
            self.bump_l += bump_a * (dl - self.bump_l);
            self.bump_r += bump_a * (dr - self.bump_r);
            let xl = dl + self.bump_l * 0.18 * self.drive;
            let xr = dr + self.bump_r * 0.18 * self.drive;

            // 2x oversampled magnetic hysteresis step
            let mid_l = 0.5 * (self.prev_in_l + xl);
            let mid_r = 0.5 * (self.prev_in_r + xr);
            self.prev_in_l = xl;
            self.prev_in_r = xr;

            let y1_l = Self::hyst_step(mid_l, &mut self.mag_l, drive_g, bias_off, hyst_alpha);
            let y2_l = Self::hyst_step(xl, &mut self.mag_l, drive_g, bias_off, hyst_alpha);
            let y1_r = Self::hyst_step(mid_r, &mut self.mag_r, drive_g, bias_off, hyst_alpha);
            let y2_r = Self::hyst_step(xr, &mut self.mag_r, drive_g, bias_off, hyst_alpha);

            let mut sl = 0.5 * (y1_l + y2_l) * norm_g;
            let mut sr_v = 0.5 * (y1_r + y2_r) * norm_g;

            // DC blocker removes asymmetry bias offset
            let dc_l = sl - self.dc_x_l + 0.996 * self.dc_y_l;
            self.dc_x_l = sl;
            self.dc_y_l = dc_l;
            let dc_r = sr_v - self.dc_x_r + 0.996 * self.dc_y_r;
            self.dc_x_r = sr_v;
            self.dc_y_r = dc_r;

            // Tape HF rolloff
            self.lp_l += lp_a * (dc_l - self.lp_l);
            self.lp_r += lp_a * (dc_r - self.lp_r);
            sl = self.lp_l;
            sr_v = self.lp_r;

            // Wow/flutter modulated delay line
            self.delay_l[self.write_pos] = sl;
            self.delay_r[self.write_pos] = sr_v;
            if self.flutter > 1e-4 {
                self.lfo_wow = (self.lfo_wow + wow_inc) % TWO_PI;
                self.lfo_flut = (self.lfo_flut + flut_inc) % TWO_PI;
                let mod_samps = 12.0 + self.flutter * (6.0 * self.lfo_wow.sin() + 1.8 * self.lfo_flut.sin());
                let read_f = (self.write_pos as f64 - mod_samps).rem_euclid(512.0);
                let i0 = read_f.floor() as usize & 511;
                let i1 = (i0 + 1) & 511;
                let frac = read_f - read_f.floor();
                sl = self.delay_l[i0] + (self.delay_l[i1] - self.delay_l[i0]) * frac;
                sr_v = self.delay_r[i0] + (self.delay_r[i1] - self.delay_r[i0]) * frac;
            }
            self.write_pos = (self.write_pos + 1) & 511;

            out_l[i] = (dl * dry + sl * out_g * wet) as f32;
            out_r[i] = (dr * dry + sr_v * out_g * wet) as f32;
        }
    }
}

export_clap_plugin!(TapeForge);
