pub mod comp;
pub mod delay;
pub mod drums;
pub mod eq;
pub mod external;
pub mod filter;
pub mod limiter;
pub mod modulator;
pub mod pitch;
pub mod reverb;
pub mod sampler;
pub mod saturator;
pub mod script;
pub mod sculpt;
pub mod spatial;
pub mod synth;

use crate::clip::Pool;
use crate::math::{clamp, flush_denormal, DcBlocker, BRICKWALL_AMP};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum DeviceKind {
    None = 0,
    WaveSculpt = 1,
    Eq = 2,
    Compressor = 3,
    Limiter = 4,
    Reverb = 5,
    Delay = 6,
    Saturator = 7,
    Pitch = 8,
    Modulator = 9,
    Spatial = 10,
    Synth = 11,
    Drums = 12,
    Sampler = 13,
    Filter = 14,
    Script = 15,
    External = 16,
}

impl DeviceKind {
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::WaveSculpt,
            2 => Self::Eq,
            3 => Self::Compressor,
            4 => Self::Limiter,
            5 => Self::Reverb,
            6 => Self::Delay,
            7 => Self::Saturator,
            8 => Self::Pitch,
            9 => Self::Modulator,
            10 => Self::Spatial,
            11 => Self::Synth,
            12 => Self::Drums,
            13 => Self::Sampler,
            14 => Self::Filter,
            15 => Self::Script,
            16 => Self::External,
            _ => Self::None,
        }
    }
}

pub struct Context<'a> {
    pub sr: f64,
    pub bpm: f64,
    pub playhead_sec: f64,
    pub playing: bool,
    pub sc_l: Option<&'a [f64]>,
    pub sc_r: Option<&'a [f64]>,
    pub clips: &'a Pool,
}

pub enum Device {
    WaveSculpt(sculpt::WaveSculpt),
    Eq(eq::Eq),
    Compressor(comp::Compressor),
    Limiter(limiter::Limiter),
    Reverb(reverb::Reverb),
    Delay(delay::Delay),
    Saturator(saturator::Saturator),
    Pitch(pitch::Pitch),
    Modulator(modulator::Modulator),
    Spatial(spatial::Spatial),
    Synth(synth::Synth),
    Drums(drums::Drums),
    Sampler(sampler::Sampler),
    Filter(filter::Filter),
    Script(script::Script),
    External(external::External),
}

pub struct Slot {
    pub id: u32,
    pub bypassed: bool,
    pub device: Device,
    dc_l: DcBlocker,
    dc_r: DcBlocker,
}

impl Slot {
    pub fn new(id: u32, kind: DeviceKind, sr: f64) -> Option<Self> {
        let device = match kind {
            DeviceKind::None => return None,
            DeviceKind::WaveSculpt => Device::WaveSculpt(sculpt::WaveSculpt::new(sr)),
            DeviceKind::Eq => Device::Eq(eq::Eq::new(sr)),
            DeviceKind::Compressor => Device::Compressor(comp::Compressor::new(sr)),
            DeviceKind::Limiter => Device::Limiter(limiter::Limiter::new(sr)),
            DeviceKind::Reverb => Device::Reverb(reverb::Reverb::new(sr)),
            DeviceKind::Delay => Device::Delay(delay::Delay::new(sr)),
            DeviceKind::Saturator => Device::Saturator(saturator::Saturator::new(sr)),
            DeviceKind::Pitch => Device::Pitch(pitch::Pitch::new(sr)),
            DeviceKind::Modulator => Device::Modulator(modulator::Modulator::new(sr)),
            DeviceKind::Spatial => Device::Spatial(spatial::Spatial::new(sr)),
            DeviceKind::Synth => Device::Synth(synth::Synth::new(sr)),
            DeviceKind::Drums => Device::Drums(drums::Drums::new(sr)),
            DeviceKind::Sampler => Device::Sampler(sampler::Sampler::new(sr)),
            DeviceKind::Filter => Device::Filter(filter::Filter::new(sr)),
            DeviceKind::Script => Device::Script(script::Script::new(sr)),
            DeviceKind::External => Device::External(external::External::new(sr)),
        };
        Some(Self {
            id,
            bypassed: false,
            device,
            dc_l: DcBlocker::new(sr),
            dc_r: DcBlocker::new(sr),
        })
    }

    pub fn kind(&self) -> DeviceKind {
        match self.device {
            Device::WaveSculpt(_) => DeviceKind::WaveSculpt,
            Device::Eq(_) => DeviceKind::Eq,
            Device::Compressor(_) => DeviceKind::Compressor,
            Device::Limiter(_) => DeviceKind::Limiter,
            Device::Reverb(_) => DeviceKind::Reverb,
            Device::Delay(_) => DeviceKind::Delay,
            Device::Saturator(_) => DeviceKind::Saturator,
            Device::Pitch(_) => DeviceKind::Pitch,
            Device::Modulator(_) => DeviceKind::Modulator,
            Device::Spatial(_) => DeviceKind::Spatial,
            Device::Synth(_) => DeviceKind::Synth,
            Device::Drums(_) => DeviceKind::Drums,
            Device::Sampler(_) => DeviceKind::Sampler,
            Device::Filter(_) => DeviceKind::Filter,
            Device::Script(_) => DeviceKind::Script,
            Device::External(_) => DeviceKind::External,
        }
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        if !value.is_finite() {
            return;
        }
        match &mut self.device {
            Device::WaveSculpt(d) => d.set_param(param_id, value),
            Device::Eq(d) => d.set_param(param_id, value),
            Device::Compressor(d) => d.set_param(param_id, value),
            Device::Limiter(d) => d.set_param(param_id, value),
            Device::Reverb(d) => d.set_param(param_id, value),
            Device::Delay(d) => d.set_param(param_id, value),
            Device::Saturator(d) => d.set_param(param_id, value),
            Device::Pitch(d) => d.set_param(param_id, value),
            Device::Modulator(d) => d.set_param(param_id, value),
            Device::Spatial(d) => d.set_param(param_id, value),
            Device::Synth(d) => d.set_param(param_id, value),
            Device::Drums(d) => d.set_param(param_id, value),
            Device::Sampler(d) => d.set_param(param_id, value),
            Device::Filter(d) => d.set_param(param_id, value),
            Device::Script(d) => d.set_param(param_id, value),
            Device::External(d) => d.set_param(param_id, value),
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match &self.device {
            Device::WaveSculpt(d) => d.get_param(param_id),
            Device::Eq(d) => d.get_param(param_id),
            Device::Compressor(d) => d.get_param(param_id),
            Device::Limiter(d) => d.get_param(param_id),
            Device::Reverb(d) => d.get_param(param_id),
            Device::Delay(d) => d.get_param(param_id),
            Device::Saturator(d) => d.get_param(param_id),
            Device::Pitch(d) => d.get_param(param_id),
            Device::Modulator(d) => d.get_param(param_id),
            Device::Spatial(d) => d.get_param(param_id),
            Device::Synth(d) => d.get_param(param_id),
            Device::Drums(d) => d.get_param(param_id),
            Device::Sampler(d) => d.get_param(param_id),
            Device::Filter(d) => d.get_param(param_id),
            Device::Script(d) => d.get_param(param_id),
            Device::External(d) => d.get_param(param_id),
        }
    }

    pub fn latency_samples(&self) -> usize {
        if self.bypassed {
            return 0;
        }
        match &self.device {
            Device::Eq(d) => d.latency_samples(),
            Device::Compressor(d) => d.latency_samples(),
            Device::Limiter(d) => d.latency_samples(),
            Device::Pitch(d) => d.latency_samples(),
            Device::Script(d) => d.latency_samples(),
            Device::External(d) => d.latency_samples(),
            _ => 0,
        }
    }

    pub fn gain_reduction_db(&self) -> f64 {
        if self.bypassed {
            return 0.0;
        }
        match &self.device {
            Device::Compressor(d) => d.gr_db(),
            Device::Limiter(d) => d.gr_db(),
            _ => 0.0,
        }
    }

    pub fn active_voices(&self) -> usize {
        match &self.device {
            Device::Synth(d) => d.active_voices(),
            Device::Drums(d) => d.active_voices(),
            Device::Sampler(d) => d.active_voices(),
            _ => 0,
        }
    }

    pub fn process(&mut self, l: &mut [f64], r: &mut [f64], frames: usize, ctx: &Context<'_>) {
        if self.bypassed {
            return;
        }
        match &mut self.device {
            Device::WaveSculpt(d) => d.process(l, r, frames, ctx),
            Device::Eq(d) => d.process(l, r, frames, ctx),
            Device::Compressor(d) => d.process(l, r, frames, ctx),
            Device::Limiter(d) => d.process(l, r, frames, ctx),
            Device::Reverb(d) => d.process(l, r, frames, ctx),
            Device::Delay(d) => d.process(l, r, frames, ctx),
            Device::Saturator(d) => d.process(l, r, frames, ctx),
            Device::Pitch(d) => d.process(l, r, frames, ctx),
            Device::Modulator(d) => d.process(l, r, frames, ctx),
            Device::Spatial(d) => d.process(l, r, frames, ctx),
            Device::Synth(d) => d.process(l, r, frames, ctx),
            Device::Drums(d) => d.process(l, r, frames, ctx),
            Device::Sampler(d) => d.process(l, r, frames, ctx),
            Device::Filter(d) => d.process(l, r, frames, ctx),
            Device::Script(d) => {
                d.process(l, r, frames, ctx);
                // Mandatory safety watchdog on external/script DSP slots: NaN/DC/+18dBFS clip
                let n = frames.min(l.len()).min(r.len());
                for i in 0..n {
                    let sl = clamp(self.dc_l.process(l[i]), -BRICKWALL_AMP, BRICKWALL_AMP);
                    let sr = clamp(self.dc_r.process(r[i]), -BRICKWALL_AMP, BRICKWALL_AMP);
                    l[i] = flush_denormal(sl);
                    r[i] = flush_denormal(sr);
                }
            }
            Device::External(_) => {}
        }
    }

    pub fn release(&mut self) {
        match &mut self.device {
            Device::Reverb(d) => d.release(),
            Device::Delay(d) => d.release(),
            Device::Pitch(d) => d.release(),
            Device::Modulator(d) => d.release(),
            Device::Spatial(d) => d.release(),
            Device::Compressor(d) => d.release(),
            Device::Limiter(d) => d.release(),
            Device::Sampler(d) => d.release(),
            Device::Script(d) => d.release(),
            Device::External(d) => d.release(),
            _ => {}
        }
        self.dc_l.reset();
        self.dc_r.reset();
    }
}
