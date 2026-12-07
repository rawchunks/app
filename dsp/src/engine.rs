use crate::automation::{Lane, Target};
use crate::bounce::{encode_flac, encode_wav};
use crate::clip::{Anchor, Placement, Pool};
use crate::devices::{sampler::Zone, Context, Device, DeviceKind, Slot};
use crate::math::{
    clamp, db_to_lin, flush_denormal, mix_add_scaled, quantize_f64_to_f32, FilterKind, Svf,
    MAX_BLOCK,
};
use crate::meter::{Meter, MAX_TRACK_METERS};
use crate::pdc::{CompLine, Plan};
use crate::transport::Transport;
use core::f64::consts::PI;

pub const TRANSFER_LEN: usize = 65536; // 256 KB fixed zero-fragmentation PCM transfer window

#[derive(Clone, Debug)]
pub struct ChannelStrip {
    pub trim_db: f64,
    pub hpf_hz: f64,
    pub width: f64,
    pub pan: f64,
    pub polarity: bool,
    pub mono: bool,
    pub volume: f64,
    pub mute: bool,
    pub solo: bool,
    pub dim: bool,
    pub send_a: f64,
    pub send_b: f64,
    pub out_bus: u32,
    pub sidechain_src: i32,

    hpf_l: Svf,
    hpf_r: Svf,
    last_hpf_hz: f64,
}

impl ChannelStrip {
    pub fn new(sr: f64) -> Self {
        let mut s = Self {
            trim_db: 0.0,
            hpf_hz: 0.0,
            width: 1.0,
            pan: 0.0,
            polarity: false,
            mono: false,
            volume: 1.0,
            mute: false,
            solo: false,
            dim: false,
            send_a: 0.0,
            send_b: 0.0,
            out_bus: 0,
            sidechain_src: -1,
            hpf_l: Svf::new(),
            hpf_r: Svf::new(),
            last_hpf_hz: 0.0,
        };
        s.hpf_l.configure(FilterKind::HighPass, 20.0, 0.707, 0.0, sr);
        s.hpf_r.configure(FilterKind::HighPass, 20.0, 0.707, 0.0, sr);
        s
    }

    pub fn reset(&mut self, sr: f64) {
        self.trim_db = 0.0;
        self.hpf_hz = 0.0;
        self.width = 1.0;
        self.pan = 0.0;
        self.polarity = false;
        self.mono = false;
        self.volume = 1.0;
        self.mute = false;
        self.solo = false;
        self.dim = false;
        self.send_a = 0.0;
        self.send_b = 0.0;
        self.out_bus = 0;
        self.sidechain_src = -1;
        self.hpf_l.reset();
        self.hpf_r.reset();
        self.last_hpf_hz = 0.0;
        self.hpf_l.configure(FilterKind::HighPass, 20.0, 0.707, 0.0, sr);
        self.hpf_r.configure(FilterKind::HighPass, 20.0, 0.707, 0.0, sr);
    }

    #[inline]
    pub fn sync_hpf(&mut self, hz: f64, sr: f64) {
        if hz >= 18.0 && (hz - self.last_hpf_hz).abs() > 0.25 {
            let fc = clamp(hz, 18.0, 2000.0);
            self.hpf_l.configure(FilterKind::HighPass, fc, 0.707, 0.0, sr);
            self.hpf_r.configure(FilterKind::HighPass, fc, 0.707, 0.0, sr);
            self.last_hpf_hz = hz;
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ScheduledNote {
    pub start_sample: u64,
    pub duration_sec: f64,
    pub midi: u8,
    pub velocity: f64,
    pub wave: i32,
    pub lpf_hz: f64,
    pub hpf_hz: f64,
    pub pan: f64,
    pub gain: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct ScheduledDrum {
    pub start_sample: u64,
    pub voice: u32,
    pub velocity: f64,
    pub pan: f64,
    pub tune_semi: f64,
    pub decay_scale: f64,
}

pub struct Track {
    pub id: u32,
    pub strip: ChannelStrip,
    pub placements: Vec<Placement>,
    pub slots: Vec<Slot>,
    pub lanes: Vec<Lane>,
    pub scheduled_notes: Vec<ScheduledNote>,
    pub scheduled_drums: Vec<ScheduledDrum>,
    pub pdc_line: CompLine,
    pub buf_l: Vec<f64>,
    pub buf_r: Vec<f64>,
    pub peak_l: f32,
    pub peak_r: f32,
    pub rms_l: f32,
    pub rms_r: f32,
    pub gr_db: f32,
}

impl Track {
    pub fn new(id: u32, sr: f64) -> Self {
        Self {
            id,
            strip: ChannelStrip::new(sr),
            placements: Vec::new(),
            slots: Vec::new(),
            lanes: Vec::new(),
            scheduled_notes: Vec::new(),
            scheduled_drums: Vec::new(),
            pdc_line: CompLine::new(),
            buf_l: vec![0.0; MAX_BLOCK],
            buf_r: vec![0.0; MAX_BLOCK],
            peak_l: 0.0,
            peak_r: 0.0,
            rms_l: 0.0,
            rms_r: 0.0,
            gr_db: 0.0,
        }
    }

    pub fn intrinsic_latency(&self) -> usize {
        self.slots.iter().map(|s| s.latency_samples()).sum()
    }

    pub fn clear_and_shrink(&mut self, sr: f64) {
        self.strip.reset(sr);
        for mut p in self.placements.drain(..) {
            p.anchors.clear();
            p.anchors.shrink_to_fit();
        }
        self.placements.shrink_to_fit();
        for mut s in self.slots.drain(..) {
            s.release();
        }
        self.slots.shrink_to_fit();
        for mut l in self.lanes.drain(..) {
            l.clear_and_shrink();
        }
        self.lanes.shrink_to_fit();
        self.scheduled_notes.clear();
        self.scheduled_notes.shrink_to_fit();
        self.scheduled_drums.clear();
        self.scheduled_drums.shrink_to_fit();
        self.pdc_line.clear_and_shrink();
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.peak_l = 0.0;
        self.peak_r = 0.0;
        self.rms_l = 0.0;
        self.rms_r = 0.0;
        self.gr_db = 0.0;
    }

    pub fn drop_buffers(&mut self) {
        self.clear_and_shrink(48000.0);
        self.buf_l.clear();
        self.buf_l.shrink_to_fit();
        self.buf_r.clear();
        self.buf_r.shrink_to_fit();
    }
}

/// Single-path 64-bit Rust/WASM DSP Engine.
pub struct Engine {
    pub sample_rate: f64,
    pub transport: Transport,
    pub clips: Pool,
    pub tracks: Vec<Track>, // index 0 is ALWAYS master (id == 0)
    pub aux_a_track: Option<u32>,
    pub aux_b_track: Option<u32>,
    pub pdc: Plan,
    pub meter: Meter,

    // Fixed pre-allocated I/O, sidechain, timeline, and zero-fragmentation transfer buffers
    pub transfer_buf: Vec<f32>,
    pub io_in_l: Vec<f32>,
    pub io_in_r: Vec<f32>,
    pub io_out_l: Vec<f32>,
    pub io_out_r: Vec<f32>,
    pub ext_in_l: Vec<f32>,
    pub ext_in_r: Vec<f32>,
    pub ext_out_l: Vec<f32>,
    pub ext_out_r: Vec<f32>,
    sc_l: Vec<f64>,
    sc_r: Vec<f64>,
    t_samples: Vec<u64>,
    track_records: Vec<(u32, f32, f32, f32, f32, f32, u32, u32)>,

    // Offline bounce result bytes & standalone FLAC encoder scratch (cleared & shrunk on reset/release)
    pub bounce_bytes: Vec<u8>,
    pub flac_in_l: Vec<f32>,
    pub flac_in_r: Vec<f32>,
    pub flac_sr: u32,
    pub flac_bits: u16,
}

impl Engine {
    pub fn new(sample_rate: f64) -> Self {
        let sr = sample_rate.clamp(8000.0, 192000.0);
        let mut tracks = Vec::with_capacity(8);
        tracks.push(Track::new(0, sr)); // Master track = ID 0
        let mut engine = Self {
            sample_rate: sr,
            transport: Transport::new(sr),
            clips: Pool::new(),
            tracks,
            aux_a_track: None,
            aux_b_track: None,
            pdc: Plan::new(),
            meter: Meter::new(sr),
            transfer_buf: vec![0.0_f32; TRANSFER_LEN],
            io_in_l: vec![0.0_f32; MAX_BLOCK],
            io_in_r: vec![0.0_f32; MAX_BLOCK],
            io_out_l: vec![0.0_f32; MAX_BLOCK],
            io_out_r: vec![0.0_f32; MAX_BLOCK],
            ext_in_l: vec![0.0_f32; MAX_BLOCK],
            ext_in_r: vec![0.0_f32; MAX_BLOCK],
            ext_out_l: vec![0.0_f32; MAX_BLOCK],
            ext_out_r: vec![0.0_f32; MAX_BLOCK],
            sc_l: vec![0.0_f64; MAX_BLOCK],
            sc_r: vec![0.0_f64; MAX_BLOCK],
            t_samples: vec![0u64; MAX_BLOCK],
            track_records: Vec::with_capacity(MAX_TRACK_METERS),
            bounce_bytes: Vec::new(),
            flac_in_l: Vec::new(),
            flac_in_r: Vec::new(),
            flac_sr: 48000,
            flac_bits: 24,
        };
        engine.sync_pdc();
        engine
    }

    pub fn track_index(&self, track_id: u32) -> Option<usize> {
        self.tracks.iter().position(|t| t.id == track_id)
    }

    pub fn create_track(&mut self, track_id: u32) -> bool {
        if track_id == 0 || self.track_index(track_id).is_some() {
            return false;
        }
        self.tracks.push(Track::new(track_id, self.sample_rate));
        self.sync_pdc();
        true
    }

    pub fn remove_track(&mut self, track_id: u32) -> bool {
        if track_id == 0 {
            return false;
        }
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let mut removed = self.tracks.remove(idx);
        removed.drop_buffers();
        self.tracks.shrink_to_fit();
        if self.aux_a_track == Some(track_id) {
            self.aux_a_track = None;
        }
        if self.aux_b_track == Some(track_id) {
            self.aux_b_track = None;
        }
        for t in &mut self.tracks {
            if t.strip.out_bus == track_id {
                t.strip.out_bus = 0;
            }
            if t.strip.sidechain_src == track_id as i32 {
                t.strip.sidechain_src = -1;
            }
        }
        self.sync_pdc();
        true
    }

    pub fn assign_aux(&mut self, aux_a: i32, aux_b: i32) {
        self.aux_a_track = if aux_a > 0 { Some(aux_a as u32) } else { None };
        self.aux_b_track = if aux_b > 0 { Some(aux_b as u32) } else { None };
        self.sync_pdc();
    }

    /// Recompute exact topological PDC plan & update track delay lines.
    pub fn sync_pdc(&mut self) {
        let n = self.tracks.len();
        let mut out_bus = Vec::with_capacity(n);
        let mut node_lat = Vec::with_capacity(n);
        let mut has_sa = Vec::with_capacity(n);
        let mut has_sb = Vec::with_capacity(n);

        for t in &self.tracks {
            let dst = self.track_index(t.strip.out_bus).unwrap_or(0);
            out_bus.push(dst);
            node_lat.push(t.intrinsic_latency());
            has_sa.push(t.strip.send_a > 1e-4);
            has_sb.push(t.strip.send_b > 1e-4);
        }

        let aux_a = self.aux_a_track.and_then(|id| self.track_index(id));
        let aux_b = self.aux_b_track.and_then(|id| self.track_index(id));

        self.pdc
            .recompute(n, &out_bus, &node_lat, aux_a, aux_b, &has_sa, &has_sb);

        for (i, t) in self.tracks.iter_mut().enumerate() {
            let d = self.pdc.edge_delay.get(i).copied().unwrap_or(0);
            t.pdc_line.set_delay(d, self.sample_rate);
        }
    }

    /// Strict memory discipline: clear & shrink_to_fit() all clips, prune non-master tracks,
    /// clear master placements/slots/routes/lanes, stop transport, and reset PDC to 0.
    pub fn reset(&mut self) {
        self.transport.reset();
        self.clips.clear_and_shrink();
        self.aux_a_track = None;
        self.aux_b_track = None;

        // Prune & fully drop all non-master tracks
        while self.tracks.len() > 1 {
            if let Some(mut t) = self.tracks.pop() {
                t.drop_buffers();
            }
        }
        self.tracks.shrink_to_fit();

        // Reset master track (index 0) cleanly
        if let Some(master) = self.tracks.first_mut() {
            master.clear_and_shrink(self.sample_rate);
        }

        self.pdc.clear_and_shrink();
        self.sync_pdc(); // sets total_pdc = 0 and order = [0]
        self.meter.reset();

        self.io_in_l.fill(0.0);
        self.io_in_r.fill(0.0);
        self.io_out_l.fill(0.0);
        self.io_out_r.fill(0.0);
        self.ext_in_l.fill(0.0);
        self.ext_in_r.fill(0.0);
        self.ext_out_l.fill(0.0);
        self.ext_out_r.fill(0.0);
        self.sc_l.fill(0.0);
        self.sc_r.fill(0.0);
        self.t_samples.fill(0);
        self.track_records.clear();

        self.bounce_bytes.clear();
        self.bounce_bytes.shrink_to_fit();
        self.flac_in_l.clear();
        self.flac_in_l.shrink_to_fit();
        self.flac_in_r.clear();
        self.flac_in_r.shrink_to_fit();
    }

    // --- Mixer / Channel Strip Mutators ---

    #[allow(clippy::too_many_arguments)]
    pub fn set_track_mixer(
        &mut self,
        track_id: u32,
        volume: f64,
        pan: f64,
        trim_db: f64,
        hpf_hz: f64,
        width: f64,
        polarity: bool,
        mono: bool,
        mute: bool,
        solo: bool,
        dim: bool,
        send_a: f64,
        send_b: f64,
        out_bus: u32,
        sidechain_src: i32,
    ) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let sr = self.sample_rate;
        let routing_changed;
        {
            let s = &mut self.tracks[idx].strip;
            routing_changed = s.out_bus != out_bus
                || (s.send_a > 1e-4) != (send_a > 1e-4)
                || (s.send_b > 1e-4) != (send_b > 1e-4)
                || s.sidechain_src != sidechain_src;
            s.volume = clamp(volume, 0.0, 2.5);
            s.pan = clamp(pan, -1.0, 1.0);
            s.trim_db = clamp(trim_db, -24.0, 24.0);
            s.hpf_hz = clamp(hpf_hz, 0.0, 2000.0);
            s.sync_hpf(s.hpf_hz, sr);
            s.width = clamp(width, 0.0, 2.0);
            s.polarity = polarity;
            s.mono = mono;
            s.mute = mute;
            s.solo = solo;
            s.dim = dim;
            s.send_a = clamp(send_a, 0.0, 1.5);
            s.send_b = clamp(send_b, 0.0, 1.5);
            s.out_bus = if track_id == 0 { 0 } else { out_bus };
            s.sidechain_src = sidechain_src;
        }
        if routing_changed {
            self.sync_pdc();
        }
        true
    }

    pub fn set_track_strip_field(&mut self, track_id: u32, field: u32, value: f64) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let sr = self.sample_rate;
        let mut routing_changed = false;
        {
            let s = &mut self.tracks[idx].strip;
            match field {
                0 => s.volume = clamp(value, 0.0, 2.5),
                1 => s.pan = clamp(value, -1.0, 1.0),
                2 => s.trim_db = clamp(value, -24.0, 24.0),
                3 => {
                    s.hpf_hz = clamp(value, 0.0, 2000.0);
                    s.sync_hpf(s.hpf_hz, sr);
                }
                4 => s.width = clamp(value, 0.0, 2.0),
                5 => s.polarity = value >= 0.5,
                6 => s.mono = value >= 0.5,
                7 => s.mute = value >= 0.5,
                8 => s.solo = value >= 0.5,
                9 => s.dim = value >= 0.5,
                10 => {
                    let prev = s.send_a > 1e-4;
                    s.send_a = clamp(value, 0.0, 1.5);
                    routing_changed = prev != (s.send_a > 1e-4);
                }
                11 => {
                    let prev = s.send_b > 1e-4;
                    s.send_b = clamp(value, 0.0, 1.5);
                    routing_changed = prev != (s.send_b > 1e-4);
                }
                12 => {
                    let nb = if track_id == 0 { 0 } else { value.round().max(0.0) as u32 };
                    routing_changed = s.out_bus != nb;
                    s.out_bus = nb;
                }
                13 => {
                    let sc = value.round() as i32;
                    routing_changed = s.sidechain_src != sc;
                    s.sidechain_src = sc;
                }
                _ => return false,
            }
        }
        if routing_changed {
            self.sync_pdc();
        }
        true
    }

    // --- Device Chain Mutators ---

    pub fn add_device(&mut self, track_id: u32, slot_id: u32, kind: DeviceKind, index: i32) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let Some(slot) = Slot::new(slot_id, kind, self.sample_rate) else {
            return false;
        };
        let slots = &mut self.tracks[idx].slots;
        if let Some(pos) = slots.iter().position(|s| s.id == slot_id) {
            slots[pos].release();
            slots[pos] = slot;
        } else if index >= 0 && (index as usize) < slots.len() {
            slots.insert(index as usize, slot);
        } else {
            slots.push(slot);
        }
        self.sync_pdc();
        true
    }

    pub fn remove_device(&mut self, track_id: u32, slot_id: u32) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let slots = &mut self.tracks[idx].slots;
        let Some(pos) = slots.iter().position(|s| s.id == slot_id) else {
            return false;
        };
        let mut s = slots.remove(pos);
        s.release();
        slots.shrink_to_fit();
        self.sync_pdc();
        true
    }

    pub fn move_device(&mut self, track_id: u32, slot_id: u32, to_index: usize) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let slots = &mut self.tracks[idx].slots;
        let Some(from) = slots.iter().position(|s| s.id == slot_id) else {
            return false;
        };
        let item = slots.remove(from);
        let dst = to_index.min(slots.len());
        slots.insert(dst, item);
        true
    }

    pub fn set_device_bypass(&mut self, track_id: u32, slot_id: u32, bypassed: bool) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let Some(slot) = self.tracks[idx].slots.iter_mut().find(|s| s.id == slot_id) else {
            return false;
        };
        let prev_lat = slot.latency_samples();
        slot.bypassed = bypassed;
        if slot.latency_samples() != prev_lat {
            self.sync_pdc();
        }
        true
    }

    pub fn set_device_param(&mut self, track_id: u32, slot_id: u32, param_id: u32, value: f64) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let Some(slot) = self.tracks[idx].slots.iter_mut().find(|s| s.id == slot_id) else {
            return false;
        };
        let prev_lat = slot.latency_samples();
        slot.set_param(param_id, value);
        if slot.latency_samples() != prev_lat {
            self.sync_pdc();
        }
        true
    }

    pub fn get_device_param(&self, track_id: u32, slot_id: u32, param_id: u32) -> f64 {
        let Some(idx) = self.track_index(track_id) else {
            return 0.0;
        };
        self.tracks[idx]
            .slots
            .iter()
            .find(|s| s.id == slot_id)
            .map(|s| s.get_param(param_id))
            .unwrap_or(0.0)
    }

    pub fn eq_magnitude_db(&self, track_id: u32, slot_id: u32, freq_hz: f64) -> f64 {
        let Some(idx) = self.track_index(track_id) else {
            return 0.0;
        };
        for slot in &self.tracks[idx].slots {
            if slot.id == slot_id {
                if let Device::Eq(eq) = &slot.device {
                    return eq.magnitude_db(freq_hz);
                }
            }
        }
        0.0
    }

    // --- Placements & WaveSculpt Anchors ---

    pub fn clear_placements(&mut self, track_id: u32) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        for mut p in self.tracks[idx].placements.drain(..) {
            p.anchors.clear();
            p.anchors.shrink_to_fit();
        }
        self.tracks[idx].placements.shrink_to_fit();
        true
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_placement(
        &mut self,
        track_id: u32,
        clip_id: u32,
        start_sec: f64,
        offset_sec: f64,
        duration_sec: f64,
        fade_in_sec: f64,
        fade_out_sec: f64,
        gain: f32,
    ) -> i32 {
        let Some(idx) = self.track_index(track_id) else {
            return -1;
        };
        let p = Placement {
            clip_id,
            start_sec: start_sec.max(0.0),
            offset_sec: offset_sec.max(0.0),
            duration_sec: duration_sec.max(0.001),
            fade_in_sec: fade_in_sec.max(0.0),
            fade_out_sec: fade_out_sec.max(0.0),
            gain: gain.clamp(0.0, 4.0),
            anchors: Vec::new(),
        };
        let list = &mut self.tracks[idx].placements;
        list.push(p);
        (list.len() - 1) as i32
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_placement_anchor(
        &mut self,
        track_id: u32,
        placement_idx: usize,
        position: f64,
        radius: f64,
        gain_db: f64,
        time_shift: f64,
        bend: f64,
        smash: f64,
        smooth: f64,
        sharpen: f64,
    ) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let Some(pl) = self.tracks[idx].placements.get_mut(placement_idx) else {
            return false;
        };
        pl.anchors.push(Anchor {
            position: clamp(position, 0.0, 1.0),
            radius: clamp(radius, 0.004, 0.5),
            gain_db: clamp(gain_db, -24.0, 24.0),
            time_shift: clamp(time_shift, -0.25, 0.25),
            bend: clamp(bend, -1.0, 1.0),
            smash: clamp(smash, 0.0, 1.0),
            smooth: clamp(smooth, 0.0, 1.0),
            sharpen: clamp(sharpen, 0.0, 1.0),
        });
        true
    }

    // --- Automation Lanes ---

    pub fn clear_automation(&mut self, track_id: u32, target_filter: i32, slot_id: u32, param_id: u32) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let lanes = &mut self.tracks[idx].lanes;
        if target_filter < 0 {
            for mut l in lanes.drain(..) {
                l.clear_and_shrink();
            }
            lanes.shrink_to_fit();
        } else {
            let t = Target::from_u32(target_filter as u32);
            lanes.retain(|l| !(l.target == t && (t != Target::DeviceParam || (l.slot_idx == slot_id && l.param_id == param_id))));
            lanes.shrink_to_fit();
        }
        true
    }

    pub fn add_automation_point(
        &mut self,
        track_id: u32,
        target: Target,
        slot_id: u32,
        param_id: u32,
        time_sec: f64,
        value: f64,
        curve: f64,
    ) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let lanes = &mut self.tracks[idx].lanes;
        if let Some(lane) = lanes
            .iter_mut()
            .find(|l| l.target == target && l.slot_idx == slot_id && l.param_id == param_id)
        {
            lane.enabled = true;
            lane.add_point(time_sec, value, curve);
        } else {
            let mut lane = Lane::new(target, slot_id, param_id);
            lane.add_point(time_sec, value, curve);
            lanes.push(lane);
        }
        true
    }

    // --- Instruments: Synth, Drums, Sampler ---

    #[allow(clippy::too_many_arguments)]
    pub fn synth_note_on(
        &mut self,
        track_id: u32,
        midi: u8,
        velocity: f64,
        duration_sec: f64,
        wave: i32,
        lpf_hz: f64,
        hpf_hz: f64,
        pan: f64,
        gain: f64,
    ) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        for slot in &mut self.tracks[idx].slots {
            if let Device::Synth(s) = &mut slot.device {
                s.note_on(midi, velocity, duration_sec, wave, lpf_hz, hpf_hz, pan, gain);
                return true;
            }
        }
        false
    }

    pub fn synth_note_off(&mut self, track_id: u32, midi: u8) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        for slot in &mut self.tracks[idx].slots {
            if let Device::Synth(s) = &mut slot.device {
                s.note_off(midi);
                return true;
            }
        }
        false
    }

    pub fn clear_scheduled_notes(&mut self, track_id: u32) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        self.tracks[idx].scheduled_notes.clear();
        self.tracks[idx].scheduled_notes.shrink_to_fit();
        true
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_scheduled_note(
        &mut self,
        track_id: u32,
        start_sec: f64,
        duration_sec: f64,
        midi: u8,
        velocity: f64,
        wave: i32,
        lpf_hz: f64,
        hpf_hz: f64,
        pan: f64,
        gain: f64,
    ) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let start_sample = (start_sec.max(0.0) * self.sample_rate).round() as u64;
        self.tracks[idx].scheduled_notes.push(ScheduledNote {
            start_sample,
            duration_sec: duration_sec.max(0.01),
            midi,
            velocity,
            wave,
            lpf_hz,
            hpf_hz,
            pan,
            gain,
        });
        true
    }

    pub fn drum_trigger(
        &mut self,
        track_id: u32,
        voice: u32,
        velocity: f64,
        pan: f64,
        tune_semi: f64,
        decay_scale: f64,
    ) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        for slot in &mut self.tracks[idx].slots {
            if let Device::Drums(d) = &mut slot.device {
                d.trigger(voice, velocity, pan, tune_semi, decay_scale);
                return true;
            }
        }
        false
    }

    pub fn clear_scheduled_drums(&mut self, track_id: u32) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        self.tracks[idx].scheduled_drums.clear();
        self.tracks[idx].scheduled_drums.shrink_to_fit();
        true
    }

    pub fn add_scheduled_drum(
        &mut self,
        track_id: u32,
        start_sec: f64,
        voice: u32,
        velocity: f64,
        pan: f64,
        tune_semi: f64,
        decay_scale: f64,
    ) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        let start_sample = (start_sec.max(0.0) * self.sample_rate).round() as u64;
        self.tracks[idx].scheduled_drums.push(ScheduledDrum {
            start_sample,
            voice,
            velocity,
            pan,
            tune_semi,
            decay_scale,
        });
        true
    }

    pub fn sampler_clear_zones(&mut self, track_id: u32) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        for slot in &mut self.tracks[idx].slots {
            if let Device::Sampler(s) = &mut slot.device {
                s.clear_zones();
                return true;
            }
        }
        false
    }

    #[allow(clippy::too_many_arguments)]
    pub fn sampler_add_zone(
        &mut self,
        track_id: u32,
        clip_id: u32,
        low_note: u8,
        high_note: u8,
        root_note: u8,
        low_vel: f64,
        high_vel: f64,
        start_sec: f64,
        end_sec: f64,
        loop_mode: bool,
        gain_db: f64,
        pan: f64,
    ) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        for slot in &mut self.tracks[idx].slots {
            if let Device::Sampler(s) = &mut slot.device {
                s.add_zone(Zone {
                    clip_id,
                    low_note,
                    high_note,
                    root_note,
                    low_vel,
                    high_vel,
                    start_sec,
                    end_sec,
                    loop_mode,
                    gain_db,
                    pan,
                });
                return true;
            }
        }
        false
    }

    pub fn sampler_note_on(&mut self, track_id: u32, midi: u8, velocity: f64, pan: f64) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        for slot in &mut self.tracks[idx].slots {
            if let Device::Sampler(s) = &mut slot.device {
                s.note_on(midi, velocity, pan, &self.clips);
                return true;
            }
        }
        false
    }

    pub fn sampler_note_off(&mut self, track_id: u32, midi: u8) -> bool {
        let Some(idx) = self.track_index(track_id) else {
            return false;
        };
        for slot in &mut self.tracks[idx].slots {
            if let Device::Sampler(s) = &mut slot.device {
                s.note_off(midi);
                return true;
            }
        }
        false
    }

    /// Loudness-match Master bus to `target_lufs` (e.g., -14.0 STR, -9.0 CLB, -23.0 BRC).
    /// Returns the applied gain delta in dB.
    pub fn match_lufs(&mut self, target_lufs: f64) -> f64 {
        let measured = if self.meter.lufs_i > -68.0 {
            self.meter.lufs_i
        } else if self.meter.lufs_s > -68.0 {
            self.meter.lufs_s
        } else if self.meter.lufs_m > -68.0 {
            self.meter.lufs_m
        } else {
            // Estimate from master clip energy if transport hasn't measured yet
            let mut sum_sq = 0.0_f64;
            let mut count = 0usize;
            if let Some(pl) = self.tracks[0].placements.first() {
                if let Some(clip) = self.clips.get(pl.clip_id) {
                    let step = (clip.frames() / 8192).max(1);
                    let mut i = 0;
                    while i < clip.frames() {
                        let l = clip.left[i] as f64;
                        let r = if clip.right.is_empty() { l } else { clip.right[i] as f64 };
                        sum_sq += l * l + r * r;
                        count += 1;
                        i += step;
                    }
                }
            }
            if count > 0 && sum_sq > 1e-12 {
                -0.691 + 10.0 * (sum_sq / count as f64).log10()
            } else {
                target_lufs
            }
        };

        let delta = clamp(target_lufs - measured, -18.0, 18.0);
        // Apply delta to master limiter drive (if positive and limiter present) or master trim_db
        let mut applied_to_limiter = false;
        let mut trim_delta = 0.0;
        for slot in &mut self.tracks[0].slots {
            if let Device::Limiter(lim) = &mut slot.device {
                if delta >= 0.0 {
                    lim.drive_db = clamp(lim.drive_db + delta, 0.0, 18.0);
                    lim.target_lufs = target_lufs;
                    applied_to_limiter = true;
                } else {
                    let reduce_drive = (-delta).min(lim.drive_db);
                    lim.drive_db -= reduce_drive;
                    trim_delta = delta + reduce_drive;
                    lim.target_lufs = target_lufs;
                    applied_to_limiter = true;
                }
                break;
            }
        }
        if !applied_to_limiter {
            trim_delta = delta;
        }
        if trim_delta.abs() > 1e-6 {
            self.tracks[0].strip.trim_db = clamp(self.tracks[0].strip.trim_db + trim_delta, -24.0, 24.0);
        }
        delta
    }

    /// Real-time 64-bit audio block processing. ZERO allocations, ZERO panics.
    pub fn process(&mut self, raw_frames: usize) {
        let frames = raw_frames.clamp(1, MAX_BLOCK);
        let sr = self.sample_rate;
        let inv_sr = 1.0 / sr;
        let playing = self.transport.playing;
        let bpm = self.transport.bpm;

        // Precompute sample-exact timeline positions for this block (handles mid-block loop wrap)
        let mut min_sample = u64::MAX;
        let mut max_sample = 0u64;
        for i in 0..frames {
            let s = self.transport.step_sample();
            self.t_samples[i] = s;
            if s < min_sample {
                min_sample = s;
            }
            if s > max_sample {
                max_sample = s;
            }
        }
        let min_sec = (min_sample as f64) * inv_sr;
        let max_sec = (max_sample as f64) * inv_sr;

        let any_solo = self.tracks.iter().skip(1).any(|t| t.strip.solo);
        let aux_a_idx = self.aux_a_track.and_then(|id| self.track_index(id));
        let aux_b_idx = self.aux_b_track.and_then(|id| self.track_index(id));

        // Zero all track summing buffers before DAG walk
        for t in &mut self.tracks {
            t.buf_l[..frames].fill(0.0);
            t.buf_r[..frames].fill(0.0);
        }

        self.track_records.clear();
        let mut total_voices = 0usize;
        let mut master_comp_gr = 0.0_f64;
        let mut master_lim_gr = 0.0_f64;

        let order_len = self.pdc.order.len();
        for ord_pos in 0..order_len {
            let idx = self.pdc.order[ord_pos];
            if idx >= self.tracks.len() {
                continue;
            }
            let track_id = self.tracks[idx].id;
            let d_in = self.pdc.d_in.get(idx).copied().unwrap_or(0);
            let out_bus_id = self.tracks[idx].strip.out_bus;
            let sc_src_id = self.tracks[idx].strip.sidechain_src;

            // Prepare sidechain key copy into pre-allocated scratch (zero alloc, borrow-safe)
            let has_sc = if sc_src_id >= 0 {
                if let Some(sc_idx) = self.track_index(sc_src_id as u32) {
                    if sc_idx != idx {
                        self.sc_l[..frames].copy_from_slice(&self.tracks[sc_idx].buf_l[..frames]);
                        self.sc_r[..frames].copy_from_slice(&self.tracks[sc_idx].buf_r[..frames]);
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            } else {
                false
            };

            let is_bus = idx == 0
                || Some(idx) == aux_a_idx
                || Some(idx) == aux_b_idx
                || self
                    .tracks
                    .iter()
                    .enumerate()
                    .any(|(j, tr)| j != idx && tr.id != 0 && tr.strip.out_bus == track_id);

            let audible = if idx == 0 {
                !self.tracks[idx].strip.mute
            } else {
                !self.tracks[idx].strip.mute && (!any_solo || self.tracks[idx].strip.solo || is_bus)
            };

            let track = &mut self.tracks[idx];

            // 1. Render clip placements (compact Vec<f32> promoted to f64!)
            if playing && !track.placements.is_empty() {
                for pl in &track.placements {
                    if pl.start_sec + pl.duration_sec < min_sec || pl.start_sec > max_sec + inv_sr {
                        continue;
                    }
                    let Some(clip) = self.clips.get(pl.clip_id) else {
                        continue;
                    };
                    for i in 0..frames {
                        let t_sec = (self.t_samples[i] as f64) * inv_sr;
                        let (cl, cr) = pl.sample_at(clip, t_sec);
                        track.buf_l[i] += cl;
                        track.buf_r[i] += cr;
                    }
                }
            }

            // 2. Trigger scheduled synth notes & drum hits falling inside this block
            if playing {
                if !track.scheduled_notes.is_empty() {
                    let s0 = min_sample;
                    let s1 = max_sample;
                    for note in &track.scheduled_notes {
                        if note.start_sample >= s0 && note.start_sample <= s1 {
                            for slot in &mut track.slots {
                                match &mut slot.device {
                                    Device::Synth(s) => {
                                        s.note_on(
                                            note.midi,
                                            note.velocity,
                                            note.duration_sec,
                                            note.wave,
                                            note.lpf_hz,
                                            note.hpf_hz,
                                            note.pan,
                                            note.gain,
                                        );
                                        break;
                                    }
                                    Device::Sampler(smp) => {
                                        smp.note_on(note.midi, note.velocity, note.pan, &self.clips);
                                        break;
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                }
                if !track.scheduled_drums.is_empty() {
                    let s0 = min_sample;
                    let s1 = max_sample;
                    for hit in &track.scheduled_drums {
                        if hit.start_sample >= s0 && hit.start_sample <= s1 {
                            for slot in &mut track.slots {
                                if let Device::Drums(d) = &mut slot.device {
                                    d.trigger(
                                        hit.voice,
                                        hit.velocity,
                                        hit.pan,
                                        hit.tune_semi,
                                        hit.decay_scale,
                                    );
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            // 3. Apply block-level DeviceParam & HPF automation (offset by -d_in for exact PDC alignment)
            let block_auto_t = (self.t_samples[0].saturating_sub(d_in as u64) as f64) * inv_sr;
            let mut has_vol_auto = false;
            let mut has_pan_auto = false;
            let mut has_trim_auto = false;
            let mut has_width_auto = false;
            let mut auto_send_a = track.strip.send_a;
            let mut auto_send_b = track.strip.send_b;

            for lane in &track.lanes {
                if !lane.enabled || lane.points.is_empty() {
                    continue;
                }
                match lane.target {
                    Target::Volume => has_vol_auto = true,
                    Target::Pan => has_pan_auto = true,
                    Target::TrimDb => has_trim_auto = true,
                    Target::Width => has_width_auto = true,
                    Target::HpfHz => {
                        if let Some(v) = lane.eval(block_auto_t) {
                            track.strip.hpf_hz = clamp(v, 0.0, 2000.0);
                            track.strip.sync_hpf(track.strip.hpf_hz, sr);
                        }
                    }
                    Target::SendA => {
                        if let Some(v) = lane.eval(block_auto_t) {
                            auto_send_a = clamp(v, 0.0, 1.5);
                        }
                    }
                    Target::SendB => {
                        if let Some(v) = lane.eval(block_auto_t) {
                            auto_send_b = clamp(v, 0.0, 1.5);
                        }
                    }
                    Target::DeviceParam => {
                        if let Some(v) = lane.eval(block_auto_t) {
                            if let Some(slot) = track.slots.iter_mut().find(|s| s.id == lane.slot_idx) {
                                slot.set_param(lane.param_id, v);
                            }
                        }
                    }
                }
            }

            // 4. Input Trim + Pre-Insert HPF
            let base_trim = db_to_lin(track.strip.trim_db);
            let hpf_on = track.strip.hpf_hz >= 18.0;
            if has_trim_auto || (track.strip.trim_db.abs() > 1e-4) || hpf_on {
                for i in 0..frames {
                    let trim_lin = if has_trim_auto {
                        let t_a = (self.t_samples[i].saturating_sub(d_in as u64) as f64) * inv_sr;
                        let mut db = track.strip.trim_db;
                        for lane in &track.lanes {
                            if lane.target == Target::TrimDb {
                                if let Some(v) = lane.eval(t_a) {
                                    db = clamp(v, -24.0, 24.0);
                                }
                            }
                        }
                        db_to_lin(db)
                    } else {
                        base_trim
                    };
                    let mut xl = track.buf_l[i] * trim_lin;
                    let mut xr = track.buf_r[i] * trim_lin;
                    if hpf_on {
                        xl = track.strip.hpf_l.process(xl);
                        xr = track.strip.hpf_r.process(xr);
                    }
                    track.buf_l[i] = flush_denormal(xl);
                    track.buf_r[i] = flush_denormal(xr);
                }
            }

            // 5. Process Insert Device Chain (with Modulator parameter modulation support!)
            let ctx = Context {
                sr,
                bpm,
                playhead_sec: min_sec,
                playing,
                sc_l: if has_sc { Some(&self.sc_l[..frames]) } else { None },
                sc_r: if has_sc { Some(&self.sc_r[..frames]) } else { None },
                clips: &self.clips,
            };

            let mut track_gr = 0.0_f64;
            let mut mod_targets: [(i32, u32, f64); 4] = [(-1, 0, 0.0); 4];
            let mut mod_count = 0usize;

            for slot in &mut track.slots {
                if !slot.bypassed {
                    if let Device::External(ext) = &mut slot.device {
                        ext.process_with_bridge(
                            track_id,
                            slot.id,
                            &mut track.buf_l,
                            &mut track.buf_r,
                            frames,
                            &mut self.ext_in_l,
                            &mut self.ext_in_r,
                            &mut self.ext_out_l,
                            &mut self.ext_out_r,
                        );
                    } else {
                        slot.process(&mut track.buf_l, &mut track.buf_r, frames, &ctx);
                    }
                }
                total_voices += slot.active_voices();
                let gr = slot.gain_reduction_db();
                if gr < track_gr {
                    track_gr = gr;
                }
                if idx == 0 && !slot.bypassed {
                    match &slot.device {
                        Device::Compressor(c) => master_comp_gr = master_comp_gr.min(c.gr_db()),
                        Device::Limiter(lim) => master_lim_gr = master_lim_gr.min(lim.gr_db()),
                        _ => {}
                    }
                }
                if !slot.bypassed {
                    if let Device::Modulator(m) = &slot.device {
                        if m.target_slot >= 0 && m.mod_amount.abs() > 1e-4 && mod_count < 4 {
                            mod_targets[mod_count] = (m.target_slot, m.target_param, m.last_mod_value());
                            mod_count += 1;
                        }
                    }
                }
            }

            // Apply any Modulator LFO/Env -> target device param offset cleanly
            for &(t_slot, t_param, delta) in mod_targets.iter().take(mod_count) {
                if let Some(slot) = track.slots.iter_mut().find(|s| s.id == t_slot as u32) {
                    let cur = slot.get_param(t_param);
                    slot.set_param(t_param, cur + delta);
                }
            }

            // 6. Channel Strip Output Stage: polarity (Ø), mono (Σ), width (0..2), pan, volume, dim (sample-accurate!)
            let pol = if track.strip.polarity { -1.0 } else { 1.0 };
            let mono = track.strip.mono;
            let dim_gain = if idx == 0 && track.strip.dim { 0.251188643150958 } else { 1.0 }; // -12 dB
            let base_vol = track.strip.volume * pol * dim_gain;
            let base_pan = track.strip.pan;
            let base_width = track.strip.width;

            let mut pk_l = 0.0_f64;
            let mut pk_r = 0.0_f64;
            let mut sq_l = 0.0_f64;
            let mut sq_r = 0.0_f64;

            for i in 0..frames {
                let mut vol = base_vol;
                let mut pan = base_pan;
                let mut width = base_width;

                if has_vol_auto || has_pan_auto || has_width_auto {
                    let t_a = (self.t_samples[i].saturating_sub(d_in as u64) as f64) * inv_sr;
                    for lane in &track.lanes {
                        if !lane.enabled {
                            continue;
                        }
                        match lane.target {
                            Target::Volume => {
                                if let Some(v) = lane.eval(t_a) {
                                    vol = clamp(v, 0.0, 2.5) * pol * dim_gain;
                                }
                            }
                            Target::Pan => {
                                if let Some(v) = lane.eval(t_a) {
                                    pan = clamp(v, -1.0, 1.0);
                                }
                            }
                            Target::Width => {
                                if let Some(v) = lane.eval(t_a) {
                                    width = clamp(v, 0.0, 2.0);
                                }
                            }
                            _ => {}
                        }
                    }
                }

                let mut xl = track.buf_l[i];
                let mut xr = track.buf_r[i];

                if mono {
                    let m = 0.5 * (xl + xr);
                    xl = m;
                    xr = m;
                } else if (width - 1.0).abs() > 1e-4 {
                    let m = 0.5 * (xl + xr);
                    let s = 0.5 * (xl - xr) * width;
                    xl = m + s;
                    xr = m - s;
                }

                // Equal-power stereo pan (normalized to 1.0 at center pan=0.0!)
                let pan_angle = (pan + 1.0) * 0.25 * PI;
                let gl = pan_angle.cos() * core::f64::consts::SQRT_2 * vol;
                let gr = pan_angle.sin() * core::f64::consts::SQRT_2 * vol;

                xl = flush_denormal(xl * gl);
                xr = flush_denormal(xr * gr);
                track.buf_l[i] = xl;
                track.buf_r[i] = xr;

                pk_l = pk_l.max(xl.abs());
                pk_r = pk_r.max(xr.abs());
                sq_l += xl * xl;
                sq_r += xr * xr;
            }

            // Master mute zeros final output cleanly
            if idx == 0 && !audible {
                track.buf_l[..frames].fill(0.0);
                track.buf_r[..frames].fill(0.0);
                pk_l = 0.0;
                pk_r = 0.0;
                sq_l = 0.0;
                sq_r = 0.0;
            }

            track.peak_l = pk_l as f32;
            track.peak_r = pk_r as f32;
            track.rms_l = (sq_l / frames as f64).sqrt() as f32;
            track.rms_r = (sq_r / frames as f64).sqrt() as f32;
            track.gr_db = track_gr as f32;

            let flags = (if track.strip.mute { 1 } else { 0 })
                | (if track.strip.solo { 2 } else { 0 })
                | (if audible { 4 } else { 0 });
            let pdc_samps = (track.intrinsic_latency() + track.pdc_line.delay()) as u32;
            if self.track_records.len() < MAX_TRACK_METERS {
                self.track_records.push((
                    track_id,
                    track.peak_l,
                    track.peak_r,
                    track.rms_l,
                    track.rms_r,
                    track.gr_db,
                    pdc_samps,
                    flags,
                ));
            }

            // 7. Apply exact integer PDC compensation line & sum into out_bus + Aux A/B
            if idx != 0 {
                track.pdc_line.process_in_place(&mut track.buf_l, &mut track.buf_r, frames);

                if audible {
                    // Copy to sc scratch to satisfy split mutable borrow without unsafe
                    self.sc_l[..frames].copy_from_slice(&self.tracks[idx].buf_l[..frames]);
                    self.sc_r[..frames].copy_from_slice(&self.tracks[idx].buf_r[..frames]);

                    let dst_idx = self.track_index(out_bus_id).unwrap_or(0);
                    if dst_idx != idx {
                        mix_add_scaled(&mut self.tracks[dst_idx].buf_l, &self.sc_l, 1.0, frames);
                        mix_add_scaled(&mut self.tracks[dst_idx].buf_r, &self.sc_r, 1.0, frames);
                    }
                    if let Some(a_idx) = aux_a_idx {
                        if a_idx != idx && auto_send_a > 1e-4 {
                            mix_add_scaled(&mut self.tracks[a_idx].buf_l, &self.sc_l, auto_send_a, frames);
                            mix_add_scaled(&mut self.tracks[a_idx].buf_r, &self.sc_r, auto_send_a, frames);
                        }
                    }
                    if let Some(b_idx) = aux_b_idx {
                        if b_idx != idx && auto_send_b > 1e-4 {
                            mix_add_scaled(&mut self.tracks[b_idx].buf_l, &self.sc_l, auto_send_b, frames);
                            mix_add_scaled(&mut self.tracks[b_idx].buf_r, &self.sc_r, auto_send_b, frames);
                        }
                    }
                }
            }
        }

        // 8. Master Telemetry + 4096-pt FFT + BS.1770 LUFS + 4x True Peak + SIMD f64->f32 output
        let master = &self.tracks[0];
        self.meter.analyze_block(&master.buf_l, &master.buf_r, frames);
        self.meter.write_telemetry(
            self.transport.playhead_sec(),
            self.transport.playing,
            self.transport.bpm,
            self.pdc.total_pdc,
            master_comp_gr,
            master_lim_gr,
            total_voices,
            self.clips.byte_len(),
            master.strip.dim,
            &self.track_records,
        );

        quantize_f64_to_f32(&master.buf_l, &mut self.io_out_l, frames);
        quantize_f64_to_f32(&master.buf_r, &mut self.io_out_r, frames);
    }

    /// Headless offline bounce to WAV (format 0=WAV16, 1=WAV24, 2=WAV32f) or lossless FLAC (format 3=FLAC16).
    /// Stores output in `self.bounce_bytes` and returns byte length.
    pub fn render_offline(&mut self, start_sec: f64, duration_sec: f64, format: u32) -> usize {
        let total_frames = ((duration_sec.clamp(0.01, 600.0) * self.sample_rate).round() as usize).max(1);
        let saved_playing = self.transport.playing;
        let saved_pos = self.transport.playhead_samples;
        let saved_loop = self.transport.loop_enabled;

        self.transport.loop_enabled = false;
        self.transport.seek_sec(start_sec);
        self.transport.playing = true;

        let mut out_l = Vec::with_capacity(total_frames);
        let mut out_r = Vec::with_capacity(total_frames);
        let mut rem = total_frames;
        while rem > 0 {
            let chunk = rem.min(256);
            self.process(chunk);
            out_l.extend_from_slice(&self.io_out_l[..chunk]);
            out_r.extend_from_slice(&self.io_out_r[..chunk]);
            rem -= chunk;
        }

        // Restore live transport state
        self.transport.playing = saved_playing;
        self.transport.playhead_samples = saved_pos;
        self.transport.loop_enabled = saved_loop;

        let sr_u32 = self.sample_rate.round() as u32;
        self.bounce_bytes = match format {
            0 => encode_wav(&out_l, &out_r, sr_u32, 16),
            1 => encode_wav(&out_l, &out_r, sr_u32, 24),
            2 => encode_wav(&out_l, &out_r, sr_u32, 32),
            3 => encode_flac(&out_l, &out_r, sr_u32, 16),
            _ => encode_flac(&out_l, &out_r, sr_u32, 24),
        };
        self.bounce_bytes.len()
    }

    pub fn flac_encode_begin(&mut self, frames: usize, sample_rate: u32, bit_depth: u16) {
        self.flac_in_l = vec![0.0_f32; frames];
        self.flac_in_r = vec![0.0_f32; frames];
        self.flac_sr = sample_rate.clamp(8000, 192000);
        self.flac_bits = if bit_depth >= 24 { 24 } else { 16 };
    }

    pub fn flac_encode_write_chunk(&mut self, channel: u32, dst_offset: usize, count: usize) -> bool {
        let n = count.min(self.transfer_buf.len());
        let target = if channel == 0 {
            &mut self.flac_in_l
        } else {
            &mut self.flac_in_r
        };
        if dst_offset >= target.len() {
            return false;
        }
        let copy_n = n.min(target.len() - dst_offset);
        target[dst_offset..dst_offset + copy_n].copy_from_slice(&self.transfer_buf[..copy_n]);
        true
    }

    pub fn flac_encode_finish(&mut self) -> usize {
        self.bounce_bytes = encode_flac(&self.flac_in_l, &self.flac_in_r, self.flac_sr, self.flac_bits);
        self.flac_in_l.clear();
        self.flac_in_l.shrink_to_fit();
        self.flac_in_r.clear();
        self.flac_in_r.shrink_to_fit();
        self.bounce_bytes.len()
    }

    pub fn clear_bounce(&mut self) {
        self.bounce_bytes.clear();
        self.bounce_bytes.shrink_to_fit();
        self.flac_in_l.clear();
        self.flac_in_l.shrink_to_fit();
        self.flac_in_r.clear();
        self.flac_in_r.shrink_to_fit();
    }
}
