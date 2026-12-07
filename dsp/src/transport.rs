/// Sample-exact musical transport clock.
#[derive(Clone, Debug)]
pub struct Transport {
    pub sample_rate: f64,
    pub playing: bool,
    pub playhead_samples: u64,
    pub bpm: f64,
    pub sig_num: u32,
    pub sig_den: u32,
    pub loop_enabled: bool,
    pub loop_start_samples: u64,
    pub loop_end_samples: u64,
}

impl Transport {
    pub fn new(sample_rate: f64) -> Self {
        let sr = sample_rate.max(8000.0);
        Self {
            sample_rate: sr,
            playing: false,
            playhead_samples: 0,
            bpm: 120.0,
            sig_num: 4,
            sig_den: 4,
            loop_enabled: false,
            loop_start_samples: 0,
            loop_end_samples: (sr * 30.0) as u64,
        }
    }

    #[inline]
    pub fn playhead_sec(&self) -> f64 {
        self.playhead_samples as f64 / self.sample_rate
    }

    pub fn seek_sec(&mut self, sec: f64) {
        let s = sec.max(0.0);
        self.playhead_samples = (s * self.sample_rate).round() as u64;
    }

    pub fn set_bpm(&mut self, bpm: f64) {
        if bpm.is_finite() {
            self.bpm = bpm.clamp(20.0, 320.0);
        }
    }

    pub fn set_time_sig(&mut self, num: u32, den: u32) {
        self.sig_num = num.clamp(1, 16);
        self.sig_den = match den {
            2 | 4 | 8 | 16 => den,
            _ => 4,
        };
    }

    pub fn set_loop(&mut self, enabled: bool, start_sec: f64, end_sec: f64) {
        self.loop_enabled = enabled;
        let s = start_sec.max(0.0);
        let e = end_sec.max(s + 0.05);
        self.loop_start_samples = (s * self.sample_rate).round() as u64;
        self.loop_end_samples = (e * self.sample_rate).round() as u64;
    }

    /// Advance by 1 sample with exact loop wraparound; returns sample index of current frame.
    #[inline(always)]
    pub fn step_sample(&mut self) -> u64 {
        let cur = self.playhead_samples;
        if self.playing {
            let mut next = cur + 1;
            if self.loop_enabled
                && self.loop_end_samples > self.loop_start_samples
                && next >= self.loop_end_samples
            {
                next = self.loop_start_samples;
            }
            self.playhead_samples = next;
        }
        cur
    }

    pub fn reset(&mut self) {
        self.playing = false;
        self.playhead_samples = 0;
        self.loop_enabled = false;
        self.loop_start_samples = 0;
        self.loop_end_samples = (self.sample_rate * 30.0) as u64;
    }
}
