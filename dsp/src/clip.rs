use crate::math::{clamp, db_to_lin, hermite};
use core::f64::consts::PI;

/// Compact f32 PCM audio clip stored in linear memory (halves RAM vs f64).
/// Samples are promoted to IEEE-754 f64 at audio-graph entry.
#[derive(Clone, Debug)]
pub struct Clip {
    pub id: u32,
    pub sample_rate: f64,
    pub left: Vec<f32>,
    pub right: Vec<f32>, // empty for mono clips (saves another 50% RAM)
}

impl Clip {
    pub fn new(id: u32, channels: u32, frames: usize, sample_rate: f64) -> Self {
        let left = vec![0.0_f32; frames];
        let right = if channels >= 2 {
            vec![0.0_f32; frames]
        } else {
            Vec::new()
        };
        Self {
            id,
            sample_rate: sample_rate.max(8000.0),
            left,
            right,
        }
    }

    #[inline]
    pub fn frames(&self) -> usize {
        self.left.len()
    }

    #[inline]
    pub fn is_stereo(&self) -> bool {
        !self.right.is_empty()
    }

    #[inline]
    pub fn byte_len(&self) -> usize {
        (self.left.capacity() + self.right.capacity()) * core::mem::size_of::<f32>()
    }

    /// Read stereo f64 sample at fractional frame index using cubic Hermite interpolation.
    #[inline]
    pub fn read_f64(&self, frame_pos: f64) -> (f64, f64) {
        let len = self.left.len();
        if len == 0 || frame_pos < 0.0 || frame_pos >= len as f64 {
            return (0.0, 0.0);
        }
        let i1 = frame_pos.floor() as usize;
        let frac = frame_pos - i1 as f64;
        if frac < 1e-7 {
            let l = self.left[i1] as f64;
            let r = if self.right.is_empty() {
                l
            } else {
                self.right[i1] as f64
            };
            return (l, r);
        }
        let i0 = i1.saturating_sub(1);
        let i2 = (i1 + 1).min(len - 1);
        let i3 = (i1 + 2).min(len - 1);
        let l = hermite(
            self.left[i0] as f64,
            self.left[i1] as f64,
            self.left[i2] as f64,
            self.left[i3] as f64,
            frac,
        );
        let r = if self.right.is_empty() {
            l
        } else {
            hermite(
                self.right[i0] as f64,
                self.right[i1] as f64,
                self.right[i2] as f64,
                self.right[i3] as f64,
                frac,
            )
        };
        (l, r)
    }
}

/// C² cos⁴ WaveSculpt granular anchor applied non-destructively during placement playback.
#[derive(Clone, Copy, Debug)]
pub struct Anchor {
    pub position: f64,   // 0..1 normalized within clip
    pub radius: f64,     // 0.005..0.5
    pub gain_db: f64,    // -24..+24 dB
    pub time_shift: f64, // -0.25..+0.25 normalized shift
    pub bend: f64,       // -1..+1 asymmetry
    pub smash: f64,      // 0..1 soft-clip compression
    pub smooth: f64,     // 0..1 gentle lowpass blend
    pub sharpen: f64,    // 0..1 transient/presence accent
}

/// Compact clip placement on a track timeline.
#[derive(Clone, Debug)]
pub struct Placement {
    pub clip_id: u32,
    pub start_sec: f64,
    pub offset_sec: f64,
    pub duration_sec: f64,
    pub fade_in_sec: f64,
    pub fade_out_sec: f64,
    pub gain: f32,
    pub anchors: Vec<Anchor>,
}

impl Placement {
    /// Evaluate clip sample in 64-bit f64 at timeline time `t_sec` (returns `(0.0, 0.0)` outside bounds).
    #[inline]
    pub fn sample_at(&self, clip: &Clip, t_sec: f64) -> (f64, f64) {
        if t_sec < self.start_sec || t_sec >= self.start_sec + self.duration_sec {
            return (0.0, 0.0);
        }
        let local_sec = t_sec - self.start_sec;
        let dur = self.duration_sec.max(1e-6);
        let norm_pos = clamp(local_sec / dur, 0.0, 1.0);

        // Equal-power / smooth sine-squared fade-in & fade-out
        let mut env = self.gain as f64;
        if self.fade_in_sec > 1e-6 && local_sec < self.fade_in_sec {
            let p = clamp(local_sec / self.fade_in_sec, 0.0, 1.0);
            let s = (p * PI * 0.5).sin();
            env *= s * s;
        }
        let rem = dur - local_sec;
        if self.fade_out_sec > 1e-6 && rem < self.fade_out_sec {
            let p = clamp(rem / self.fade_out_sec, 0.0, 1.0);
            let s = (p * PI * 0.5).sin();
            env *= s * s;
        }

        // Evaluate optional C² cos⁴ WaveSculpt anchors
        let mut warp_shift = 0.0;
        let mut gain_db = 0.0;
        let mut smash = 0.0;
        let mut sharpen = 0.0;

        if !self.anchors.is_empty() {
            for a in &self.anchors {
                let r = a.radius.max(0.004);
                let dist = (norm_pos - a.position) / r;
                if dist.abs() < 1.0 {
                    // C² continuous cos⁴ window
                    let c = (dist * PI * 0.5).cos();
                    let c2 = c * c;
                    let w = c2 * c2;
                    gain_db += a.gain_db * w;
                    warp_shift += a.time_shift * w * dur;
                    smash += a.smash * w;
                    sharpen += a.sharpen * w;
                }
            }
            if gain_db.abs() > 1e-4 {
                env *= db_to_lin(clamp(gain_db, -36.0, 24.0));
            }
        }

        let src_sec = self.offset_sec + local_sec + warp_shift;
        let frame_pos = src_sec * clip.sample_rate;
        let (mut l, mut r) = clip.read_f64(frame_pos);
        l *= env;
        r *= env;

        if smash > 1e-4 {
            let k = 1.0 + smash * 4.0;
            let inv = 1.0 / k.tanh();
            l = (l * k).tanh() * inv;
            r = (r * k).tanh() * inv;
        }
        if sharpen > 1e-4 {
            let (pl, pr) = clip.read_f64((frame_pos - 1.0).max(0.0));
            l += (l - pl * env) * sharpen * 0.45;
            r += (r - pr * env) * sharpen * 0.45;
        }

        (l, r)
    }
}

/// Resident clip pool using compact Vec<f32> storage with explicit shrink_to_fit() hygiene.
#[derive(Default, Debug)]
pub struct Pool {
    clips: Vec<Clip>,
}

impl Pool {
    pub fn new() -> Self {
        Self { clips: Vec::new() }
    }

    pub fn begin(&mut self, id: u32, channels: u32, frames: usize, sample_rate: f64) {
        if let Some(pos) = self.clips.iter().position(|c| c.id == id) {
            self.clips[pos] = Clip::new(id, channels, frames, sample_rate);
        } else {
            self.clips.push(Clip::new(id, channels, frames, sample_rate));
        }
    }

    pub fn write_chunk(&mut self, id: u32, channel: u32, dst_offset: usize, data: &[f32]) -> bool {
        let Some(clip) = self.clips.iter_mut().find(|c| c.id == id) else {
            return false;
        };
        let target = if channel == 0 {
            &mut clip.left
        } else {
            if clip.right.is_empty() {
                return false;
            }
            &mut clip.right
        };
        if dst_offset >= target.len() {
            return false;
        }
        let n = data.len().min(target.len() - dst_offset);
        target[dst_offset..dst_offset + n].copy_from_slice(&data[..n]);
        true
    }

    #[inline]
    pub fn get(&self, id: u32) -> Option<&Clip> {
        self.clips.iter().find(|c| c.id == id)
    }

    pub fn remove(&mut self, id: u32) {
        if let Some(pos) = self.clips.iter().position(|c| c.id == id) {
            let removed = self.clips.swap_remove(pos);
            drop(removed);
            self.clips.shrink_to_fit();
        }
    }

    pub fn byte_len(&self) -> usize {
        self.clips.iter().map(|c| c.byte_len()).sum()
    }

    pub fn count(&self) -> usize {
        self.clips.len()
    }

    pub fn clear_and_shrink(&mut self) {
        for mut c in self.clips.drain(..) {
            c.left.clear();
            c.left.shrink_to_fit();
            c.right.clear();
            c.right.shrink_to_fit();
        }
        self.clips.shrink_to_fit();
    }
}
