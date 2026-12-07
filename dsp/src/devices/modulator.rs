use crate::devices::Context;
use crate::math::{clamp, division_to_sec, flush_denormal, DelayLine, FilterKind, Rng, Svf, TWO_PI};

/// Modulator (LFO / EnvFollower) with real-time Chorus, Flanger, Tremolo, AutoPan,
/// FilterLFO modes AND parameter-modulation offset output for track-level mod routing.
pub struct Modulator {
    pub rate_hz: f64,
    pub depth: f64,
    pub wet: f64,
    pub shape: u32, // 0=Sine, 1=Tri, 2=Saw, 3=Square, 4=SampleHold, 5=EnvFollower
    pub mode: u32,  // 0=Chorus, 1=Flanger, 2=Tremolo, 3=AutoPan, 4=FilterLfo, 5=ParamModOnly
    pub sync: bool,
    pub division: usize,
    pub phase_deg: f64,
    pub target_slot: i32,
    pub target_param: u32,
    pub mod_amount: f64,

    phase: f64,
    env: f64,
    sh_val: f64,
    prev_phase: f64,
    last_mod_out: f64,
    rng: Rng,
    line_l: DelayLine,
    line_r: DelayLine,
    flt_l: Svf,
    flt_r: Svf,
}

impl Modulator {
    pub fn new(sr: f64) -> Self {
        let s = sr.max(8000.0);
        let max_samps = ((s * 0.06) as usize).max(256);
        Self {
            rate_hz: 1.5,
            depth: 0.65,
            wet: 0.35,
            shape: 0,
            mode: 0, // Chorus default
            sync: false,
            division: 6,
            phase_deg: 90.0,
            target_slot: -1,
            target_param: 0,
            mod_amount: 0.0,
            phase: 0.0,
            env: 0.0,
            sh_val: 0.0,
            prev_phase: 0.0,
            last_mod_out: 0.0,
            rng: Rng::new(0x1337_cafe_babe_9901),
            line_l: DelayLine::new(max_samps),
            line_r: DelayLine::new(max_samps),
            flt_l: Svf::new(),
            flt_r: Svf::new(),
        }
    }

    pub fn last_mod_value(&self) -> f64 {
        self.last_mod_out * self.mod_amount
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.rate_hz = clamp(value, 0.05, 25.0),
            1 => self.depth = clamp(value, 0.0, 1.0),
            2 => self.wet = clamp(value, 0.0, 1.0),
            3 => self.shape = value.round().clamp(0.0, 5.0) as u32,
            4 => self.mode = value.round().clamp(0.0, 5.0) as u32,
            5 => self.sync = value >= 0.5,
            6 => self.division = value.round().clamp(0.0, 15.0) as usize,
            7 => self.phase_deg = clamp(value, 0.0, 360.0),
            8 => self.target_slot = value.round() as i32,
            9 => self.target_param = value.round().max(0.0) as u32,
            10 => self.mod_amount = clamp(value, -1.0, 1.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.rate_hz,
            1 => self.depth,
            2 => self.wet,
            3 => self.shape as f64,
            4 => self.mode as f64,
            5 => if self.sync { 1.0 } else { 0.0 },
            6 => self.division as f64,
            7 => self.phase_deg,
            8 => self.target_slot as f64,
            9 => self.target_param as f64,
            10 => self.mod_amount,
            _ => 0.0,
        }
    }

    #[inline(always)]
    fn eval_shape(&self, ph: f64) -> f64 {
        let p = ph.rem_euclid(1.0);
        match self.shape {
            0 => (p * TWO_PI).sin(),
            1 => 1.0 - 4.0 * (p - 0.5).abs(),
            2 => 2.0 * p - 1.0,
            3 => if p < 0.5 { 1.0 } else { -1.0 },
            4 => self.sh_val,
            _ => self.env * 2.0 - 1.0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let eff_rate = if self.sync {
            let period = division_to_sec(self.division, ctx.bpm).max(0.04);
            1.0 / period
        } else {
            self.rate_hz
        };
        let ph_inc = eff_rate / sr;
        let stereo_off = self.phase_deg / 360.0;
        let env_att = (-1.0 / (0.006 * sr)).exp();
        let env_rel = (-1.0 / (0.12 * sr)).exp();
        let wet = self.wet;
        let dry = 1.0 - wet * 0.5;

        for i in 0..n {
            let in_l = l[i];
            let in_r = r[i];

            let peak = in_l.abs().max(in_r.abs());
            let ec = if peak > self.env { env_att } else { env_rel };
            self.env = flush_denormal(peak + ec * (self.env - peak));

            self.prev_phase = self.phase;
            self.phase = (self.phase + ph_inc) % 1.0;
            if self.phase < self.prev_phase {
                self.sh_val = self.rng.next_bipolar();
            }

            let lfo_l = self.eval_shape(self.phase);
            let lfo_r = self.eval_shape(self.phase + stereo_off);
            self.last_mod_out = lfo_l * self.depth;

            match self.mode {
                0 => {
                    // Stereo Chorus (7ms..22ms modulated delay)
                    self.line_l.push(in_l);
                    self.line_r.push(in_r);
                    let dl = (0.012 + lfo_l * 0.0055 * self.depth) * sr;
                    let dr = (0.014 + lfo_r * 0.0055 * self.depth) * sr;
                    let wl = self.line_l.read_frac(dl.max(2.0));
                    let wr = self.line_r.read_frac(dr.max(2.0));
                    l[i] = flush_denormal(in_l * dry + wl * wet);
                    r[i] = flush_denormal(in_r * dry + wr * wet);
                }
                1 => {
                    // Flanger (0.8ms..6.5ms with subtle feedback)
                    let dl = (0.0032 + lfo_l * 0.0024 * self.depth) * sr;
                    let dr = (0.0032 + lfo_r * 0.0024 * self.depth) * sr;
                    let wl = self.line_l.read_frac(dl.max(2.0));
                    let wr = self.line_r.read_frac(dr.max(2.0));
                    self.line_l.push(in_l + wl * 0.45);
                    self.line_r.push(in_r + wr * 0.45);
                    l[i] = flush_denormal(in_l * dry + wl * wet);
                    r[i] = flush_denormal(in_r * dry + wr * wet);
                }
                2 => {
                    // Tremolo
                    let gl = 1.0 - self.depth * wet * 0.5 * (1.0 - lfo_l);
                    let gr = 1.0 - self.depth * wet * 0.5 * (1.0 - lfo_r);
                    l[i] = flush_denormal(in_l * gl);
                    r[i] = flush_denormal(in_r * gr);
                }
                3 => {
                    // AutoPan
                    let pan = lfo_l * self.depth * wet;
                    let gl = ((1.0 - pan) * 0.5).clamp(0.0, 1.0).sqrt() * core::f64::consts::SQRT_2;
                    let gr = ((1.0 + pan) * 0.5).clamp(0.0, 1.0).sqrt() * core::f64::consts::SQRT_2;
                    l[i] = flush_denormal(in_l * gl);
                    r[i] = flush_denormal(in_r * gr);
                }
                4 => {
                    // Modulated SVF Filter
                    if (i & 7) == 0 {
                        let base_hz = 1200.0;
                        let fc_l = clamp(base_hz * 2.0_f64.powf(lfo_l * self.depth * 2.5), 120.0, 14000.0);
                        let fc_r = clamp(base_hz * 2.0_f64.powf(lfo_r * self.depth * 2.5), 120.0, 14000.0);
                        self.flt_l.configure(FilterKind::LowPass, fc_l, 2.2, 0.0, sr);
                        self.flt_r.configure(FilterKind::LowPass, fc_r, 2.2, 0.0, sr);
                    }
                    let wl = self.flt_l.process(in_l);
                    let wr = self.flt_r.process(in_r);
                    l[i] = flush_denormal(in_l * (1.0 - wet) + wl * wet);
                    r[i] = flush_denormal(in_r * (1.0 - wet) + wr * wet);
                }
                _ => {
                    // ParamModOnly: pass audio untouched while emitting mod offset
                }
            }
        }
    }

    pub fn release(&mut self) {
        self.line_l.release();
        self.line_r.release();
    }
}
