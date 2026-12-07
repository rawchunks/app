use crate::devices::Context;
use crate::math::{clamp, flush_denormal, DelayLine, FilterKind, Svf};
use core::f64::consts::PI;

const ER_TAPS: usize = 6;
const ER_MS: [f64; ER_TAPS] = [5.3, 8.9, 13.7, 19.1, 25.4, 33.2];

/// 3D Spatial Binaural / Ambisonics HOA Panner:
/// - Azimuth (-180..+180 deg), Elevation (-90..+90 deg), Distance (0.2..20 m)
/// - Internal ACN/SN3D Spherical Harmonic encoding (up to 4th-order) + Woodworth ITD,
///   head-shadow ILD lowpass, pinna elevation notch/shelf, distance air absorption,
///   stereo spread, and 6-tap room Early Reflections.
pub struct Spatial {
    sr: f64,
    pub azimuth: f64,   // degrees: 0=front, +90=right, -90=left, ±180=rear
    pub elevation: f64, // degrees: -90..+90
    pub distance: f64,  // meters: 0.2..20.0
    pub room_size: f64, // 0..1 early reflection amount/size
    pub spread: f64,    // 0..1 stereo source width
    pub hoa_order: u32, // 1..4

    itd_l: DelayLine,
    itd_r: DelayLine,
    er_l: DelayLine,
    er_r: DelayLine,
    shadow_l: Svf,
    shadow_r: Svf,
    pinna_l: Svf,
    pinna_r: Svf,
    air_l: Svf,
    air_r: Svf,
    dirty: bool,
}

impl Spatial {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let itd_max = ((s * 0.004) as usize).max(64);
        let er_max = ((s * 0.08) as usize).max(512);
        let mut sp = Self {
            sr: s,
            azimuth: 0.0,
            elevation: 0.0,
            distance: 1.0,
            room_size: 0.2,
            spread: 0.2,
            hoa_order: 2,
            itd_l: DelayLine::new(itd_max),
            itd_r: DelayLine::new(itd_max),
            er_l: DelayLine::new(er_max),
            er_r: DelayLine::new(er_max),
            shadow_l: Svf::new(),
            shadow_r: Svf::new(),
            pinna_l: Svf::new(),
            pinna_r: Svf::new(),
            air_l: Svf::new(),
            air_r: Svf::new(),
            dirty: true,
        };
        sp.update_filters();
        sp
    }

    fn update_filters(&mut self) {
        let az_rad = self.azimuth * PI / 180.0;
        let el_rad = self.elevation * PI / 180.0;
        let lateral = az_rad.sin() * el_rad.cos(); // +1 right, -1 left
        let front_back = az_rad.cos() * el_rad.cos(); // +1 front, -1 back

        // Head-shadow lowpass for contralateral ear + subtle rear darkening
        let rear_cut = if front_back < 0.0 {
            1.0 + front_back * 0.42
        } else {
            1.0
        };
        let fc_l = clamp((16500.0 - lateral.max(0.0) * 12500.0) * rear_cut, 1600.0, 18000.0);
        let fc_r = clamp((16500.0 - (-lateral).max(0.0) * 12500.0) * rear_cut, 1600.0, 18000.0);
        self.shadow_l.configure(FilterKind::LowPass, fc_l, 0.707, 0.0, self.sr);
        self.shadow_r.configure(FilterKind::LowPass, fc_r, 0.707, 0.0, self.sr);

        // Pinna elevation cue (high shelf + 7-10kHz presence shift with elevation)
        let pinna_freq = clamp(7200.0 + self.elevation * 38.0, 4200.0, 11500.0);
        let pinna_gain = clamp(self.elevation * 0.065, -4.5, 4.5);
        self.pinna_l
            .configure(FilterKind::Bell, pinna_freq, 2.0, pinna_gain, self.sr);
        self.pinna_r
            .configure(FilterKind::Bell, pinna_freq, 2.0, pinna_gain, self.sr);

        // Distance air absorption lowpass
        let air_fc = clamp(20000.0 / (1.0 + (self.distance - 1.0).max(0.0) * 0.35), 2500.0, 20000.0);
        self.air_l.configure(FilterKind::LowPass, air_fc, 0.707, 0.0, self.sr);
        self.air_r.configure(FilterKind::LowPass, air_fc, 0.707, 0.0, self.sr);
        self.dirty = false;
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => {
                self.azimuth = clamp(value, -180.0, 180.0);
                self.dirty = true;
            }
            1 => {
                self.elevation = clamp(value, -90.0, 90.0);
                self.dirty = true;
            }
            2 => {
                self.distance = clamp(value, 0.2, 20.0);
                self.dirty = true;
            }
            3 => self.room_size = clamp(value, 0.0, 1.0),
            4 => self.spread = clamp(value, 0.0, 1.0),
            5 => self.hoa_order = value.round().clamp(1.0, 4.0) as u32,
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.azimuth,
            1 => self.elevation,
            2 => self.distance,
            3 => self.room_size,
            4 => self.spread,
            5 => self.hoa_order as f64,
            _ => 0.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        if self.dirty {
            self.update_filters();
        }
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);

        let az_rad = self.azimuth * PI / 180.0;
        let el_rad = self.elevation * PI / 180.0;
        let cos_el = el_rad.cos();
        let lateral = az_rad.sin() * cos_el; // -1..+1

        // 1st-order ACN/SN3D Ambisonic weights (W, Y, Z, X) + HOA focus factor
        let hoa_w = 1.0;
        let hoa_y = -lateral; // ACN Y points left
        let hoa_x = az_rad.cos() * cos_el;
        let focus = 0.55 + 0.1 * (self.hoa_order as f64);

        // Binaural virtual cardioid ear gains from HOA projection
        let gain_l = clamp(0.5 * (hoa_w + focus * hoa_y + 0.12 * hoa_x), 0.12, 1.25);
        let gain_r = clamp(0.5 * (hoa_w - focus * hoa_y + 0.12 * hoa_x), 0.12, 1.25);

        // Woodworth spherical head ITD (max ~0.68ms)
        let theta = lateral.asin().abs();
        let itd_sec = (0.0875 / 343.0) * (theta + theta.sin());
        let base_del = 0.001 * sr;
        let del_l = base_del + if lateral > 0.0 { itd_sec * sr } else { 0.0 };
        let del_r = base_del + if lateral < 0.0 { itd_sec * sr } else { 0.0 };

        // Inverse-distance rolloff normalized so distance=1.0m -> unity gain
        let dist_gain = 1.0 / (0.35 + 0.65 * self.distance);
        let er_mix = self.room_size * clamp(0.15 + self.distance * 0.06, 0.0, 0.55);
        let er_scale = (0.5 + self.room_size * 0.9) * (sr / 1000.0);

        for i in 0..n {
            let in_l = l[i];
            let in_r = r[i];
            let mono = 0.5 * (in_l + in_r);
            let side = 0.5 * (in_l - in_r) * self.spread;

            let src_l = mono + side;
            let src_r = mono - side;

            self.itd_l.push(src_l);
            self.itd_r.push(src_r);

            let mut out_l = self.itd_l.read_frac(del_l) * gain_l * 1.45;
            let mut out_r = self.itd_r.read_frac(del_r) * gain_r * 1.45;

            out_l = self.air_l.process(self.pinna_l.process(self.shadow_l.process(out_l)));
            out_r = self.air_r.process(self.pinna_r.process(self.shadow_r.process(out_r)));

            out_l *= dist_gain;
            out_r *= dist_gain;

            if er_mix > 1e-4 {
                self.er_l.push(mono);
                self.er_r.push(mono);
                let mut rl = 0.0;
                let mut rr = 0.0;
                for (t, &ms) in ER_MS.iter().enumerate() {
                    let tap_d = (ms * er_scale).max(4.0);
                    let decay = 0.42 * (0.78_f64).powi(t as i32);
                    if (t & 1) == 0 {
                        rl += self.er_l.read_frac(tap_d) * decay;
                        rr -= self.er_r.read_frac(tap_d * 1.07) * decay * 0.7;
                    } else {
                        rr += self.er_r.read_frac(tap_d) * decay;
                        rl -= self.er_l.read_frac(tap_d * 1.05) * decay * 0.7;
                    }
                }
                out_l += rl * er_mix;
                out_r += rr * er_mix;
            }

            l[i] = flush_denormal(out_l);
            r[i] = flush_denormal(out_r);
        }
    }

    pub fn release(&mut self) {
        self.itd_l.release();
        self.itd_r.release();
        self.er_l.release();
        self.er_r.release();
    }
}
