use crate::devices::Context;
use crate::math::{clamp, db_to_lin, flush_denormal, FilterKind, Svf};
use core::f64::consts::PI;

pub const MAX_SAMPLER_VOICES: usize = 32;

#[derive(Clone, Copy, Debug)]
pub struct Zone {
    pub clip_id: u32,
    pub low_note: u8,
    pub high_note: u8,
    pub root_note: u8,
    pub low_vel: f64,
    pub high_vel: f64,
    pub start_sec: f64,
    pub end_sec: f64, // <= 0 means full clip
    pub loop_mode: bool,
    pub gain_db: f64,
    pub pan: f64,
}

#[derive(Clone, Copy, Debug)]
struct SampleVoice {
    active: bool,
    midi: u8,
    clip_id: u32,
    frame_pos: f64,
    frame_inc: f64,
    start_frame: f64,
    end_frame: f64,
    loop_mode: bool,
    velocity: f64,
    gain: f64,
    pan: f64,
    env: f64,
    releasing: bool,
    age: u64,
    flt_l: Svf,
    flt_r: Svf,
}

impl Default for SampleVoice {
    fn default() -> Self {
        Self {
            active: false,
            midi: 60,
            clip_id: 0,
            frame_pos: 0.0,
            frame_inc: 1.0,
            start_frame: 0.0,
            end_frame: 0.0,
            loop_mode: false,
            velocity: 1.0,
            gain: 1.0,
            pan: 0.0,
            env: 0.0,
            releasing: false,
            age: 0,
            flt_l: Svf::new(),
            flt_r: Svf::new(),
        }
    }
}

/// Multi-Zone Polyphonic Sampler reading compact Vec<f32> clips directly from Engine's Pool
/// with cubic Hermite pitch resampling, per-zone velocity/note keymapping, ADSR, and SVF filter.
pub struct Sampler {
    sr: f64,
    pub attack: f64,
    pub decay: f64,
    pub sustain: f64,
    pub release: f64,
    pub cutoff: f64,
    pub resonance: f64,
    pub gain: f64,

    pub zones: Vec<Zone>,
    voices: [SampleVoice; MAX_SAMPLER_VOICES],
    counter: u64,
}

impl Sampler {
    pub fn new(sr: f64) -> Self {
        Self {
            sr: sr.max(8000.0),
            attack: 0.002,
            decay: 0.1,
            sustain: 1.0,
            release: 0.12,
            cutoff: 20000.0,
            resonance: 0.707,
            gain: 1.0,
            zones: Vec::new(),
            voices: [SampleVoice::default(); MAX_SAMPLER_VOICES],
            counter: 0,
        }
    }

    pub fn active_voices(&self) -> usize {
        self.voices.iter().filter(|v| v.active).count()
    }

    pub fn add_zone(&mut self, zone: Zone) {
        if self.zones.len() < 128 {
            self.zones.push(zone);
        }
    }

    pub fn clear_zones(&mut self) {
        self.zones.clear();
        self.zones.shrink_to_fit();
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 => self.attack = clamp(value, 0.001, 4.0),
            1 => self.decay = clamp(value, 0.005, 4.0),
            2 => self.sustain = clamp(value, 0.0, 1.0),
            3 => self.release = clamp(value, 0.005, 6.0),
            4 => self.cutoff = clamp(value, 40.0, 20000.0),
            5 => self.resonance = clamp(value, 0.5, 10.0),
            6 => self.gain = clamp(value, 0.0, 2.0),
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 => self.attack,
            1 => self.decay,
            2 => self.sustain,
            3 => self.release,
            4 => self.cutoff,
            5 => self.resonance,
            6 => self.gain,
            _ => 0.0,
        }
    }

    pub fn note_on(&mut self, midi: u8, velocity: f64, pan: f64, clips: &crate::clip::Pool) {
        let vel = clamp(velocity, 0.01, 1.0);
        let Some(zone) = self
            .zones
            .iter()
            .find(|z| midi >= z.low_note && midi <= z.high_note && vel >= z.low_vel && vel <= z.high_vel)
            .copied()
        else {
            return;
        };

        let Some(clip) = clips.get(zone.clip_id) else {
            return;
        };
        if clip.frames() == 0 {
            return;
        }

        let slot = self
            .voices
            .iter()
            .position(|v| !v.active)
            .unwrap_or_else(|| {
                self.voices
                    .iter()
                    .enumerate()
                    .min_by_key(|(_, v)| v.age)
                    .map(|(i, _)| i)
                    .unwrap_or(0)
            });

        self.counter = self.counter.wrapping_add(1);
        let pitch_ratio = 2.0_f64.powf((midi as f64 - zone.root_note as f64) / 12.0);
        let sr_ratio = clip.sample_rate / self.sr;
        let start_frame = clamp(zone.start_sec * clip.sample_rate, 0.0, (clip.frames() - 1) as f64);
        let end_frame = if zone.end_sec > zone.start_sec {
            clamp(zone.end_sec * clip.sample_rate, start_frame + 1.0, clip.frames() as f64)
        } else {
            clip.frames() as f64
        };

        let v = &mut self.voices[slot];
        v.active = true;
        v.midi = midi;
        v.clip_id = zone.clip_id;
        v.frame_pos = start_frame;
        v.frame_inc = pitch_ratio * sr_ratio;
        v.start_frame = start_frame;
        v.end_frame = end_frame;
        v.loop_mode = zone.loop_mode;
        v.velocity = vel;
        v.gain = db_to_lin(zone.gain_db);
        v.pan = clamp(zone.pan + pan, -1.0, 1.0);
        v.env = 0.0;
        v.releasing = false;
        v.age = self.counter;
        v.flt_l.reset();
        v.flt_r.reset();
        v.flt_l.configure(FilterKind::LowPass, self.cutoff, self.resonance, 0.0, self.sr);
        v.flt_r.configure(FilterKind::LowPass, self.cutoff, self.resonance, 0.0, self.sr);
    }

    pub fn note_off(&mut self, midi: u8) {
        for v in &mut self.voices {
            if v.active && v.midi == midi {
                v.releasing = true;
            }
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        let n = frames.min(l.len()).min(r.len());
        let sr = ctx.sr.max(8000.0);
        let att_step = 1.0 / (self.attack * sr).max(1.0);
        let rel_coef = (-1.0 / (self.release * sr).max(1.0)).exp();
        let use_filter = self.cutoff < 19500.0;

        for v in &mut self.voices {
            if !v.active {
                continue;
            }
            let Some(clip) = ctx.clips.get(v.clip_id) else {
                v.active = false;
                continue;
            };
            let pan_angle = (v.pan + 1.0) * 0.25 * PI;
            let pan_l = pan_angle.cos() * core::f64::consts::SQRT_2;
            let pan_r = pan_angle.sin() * core::f64::consts::SQRT_2;
            let scale = v.velocity * v.gain * self.gain;

            for i in 0..n {
                if v.frame_pos >= v.end_frame {
                    if v.loop_mode && v.end_frame > v.start_frame + 1.0 {
                        v.frame_pos = v.start_frame + (v.frame_pos - v.start_frame) % (v.end_frame - v.start_frame);
                    } else {
                        v.active = false;
                        break;
                    }
                }

                if v.releasing {
                    v.env *= rel_coef;
                    if v.env < 1e-5 {
                        v.active = false;
                        break;
                    }
                } else if v.env < 1.0 {
                    v.env = (v.env + att_step).min(1.0);
                }

                let (mut sl, mut sr_s) = clip.read_f64(v.frame_pos);
                v.frame_pos += v.frame_inc;

                if use_filter {
                    sl = v.flt_l.process(sl);
                    sr_s = v.flt_r.process(sr_s);
                }

                let g = v.env * scale;
                l[i] = flush_denormal(l[i] + sl * g * pan_l);
                r[i] = flush_denormal(r[i] + sr_s * g * pan_r);
            }
        }
    }

    pub fn release(&mut self) {
        self.clear_zones();
        for v in &mut self.voices {
            v.active = false;
        }
    }
}
