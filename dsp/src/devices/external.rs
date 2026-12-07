use crate::math::{clamp, db_to_lin, flush_denormal, DcBlocker, BRICKWALL_AMP};

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
extern "C" {
    /// Zero-allocation host bridge into the AudioWorklet CLAP 1.2 C-ABI plugin host.
    /// Reads stereo f32 input from `ext_in_l/r`, executes the track's CLAP `process()`,
    /// and writes stereo f32 output into `ext_out_l/r`. Returns 1 if processed, 0 if bypassed.
    fn ext_slot_process(track_id: u32, slot_id: u32, frames: u32) -> u32;
}

#[cfg(not(target_arch = "wasm32"))]
type NativeExternalHook = fn(u32, u32, &[f32], &[f32], &mut [f32], &mut [f32]) -> bool;

#[cfg(not(target_arch = "wasm32"))]
static mut NATIVE_HOOK: Option<NativeExternalHook> = None;

#[cfg(not(target_arch = "wasm32"))]
pub fn set_native_external_hook(hook: Option<NativeExternalHook>) {
    unsafe {
        NATIVE_HOOK = hook;
    }
}

/// Real per-track external CLAP 1.2 C-ABI plugin slot.
/// Participates in exact insert chain ordering on ANY track (0..N), exact topological PDC
/// via `latency_samples`, and enforces a mandatory NaN/Inf + DC blocker + +18 dBFS brickwall watchdog.
pub struct External {
    pub mix: f64,
    pub output_db: f64,
    pub latency: usize,
    pub active: bool,
    dc_l: DcBlocker,
    dc_r: DcBlocker,
}

impl External {
    pub fn new(sr: f64) -> Self {
        Self {
            mix: 1.0,
            output_db: 0.0,
            latency: 0,
            active: false,
            dc_l: DcBlocker::new(sr),
            dc_r: DcBlocker::new(sr),
        }
    }

    #[inline]
    pub fn latency_samples(&self) -> usize {
        if self.active {
            self.latency
        } else {
            0
        }
    }

    pub fn set_param(&mut self, param_id: u32, value: f64) {
        match param_id {
            0 | 5 => self.mix = clamp(value, 0.0, 1.0),
            1 | 6 => self.output_db = clamp(value, -24.0, 18.0),
            2 | 7 => self.latency = value.round().clamp(0.0, 8192.0) as usize,
            3 => self.active = value >= 0.5,
            _ => {}
        }
    }

    pub fn get_param(&self, param_id: u32) -> f64 {
        match param_id {
            0 | 5 => self.mix,
            1 | 6 => self.output_db,
            2 | 7 => self.latency as f64,
            3 => if self.active { 1.0 } else { 0.0 },
            _ => 0.0,
        }
    }

    /// Execute the host-side CLAP 1.2 C-ABI plugin instance bound to `(track_id, slot_id)`.
    #[allow(clippy::too_many_arguments)]
    pub fn process_with_bridge(
        &mut self,
        track_id: u32,
        slot_id: u32,
        l: &mut [f64],
        r: &mut [f64],
        frames: usize,
        ext_in_l: &mut [f32],
        ext_in_r: &mut [f32],
        ext_out_l: &mut [f32],
        ext_out_r: &mut [f32],
    ) {
        if !self.active || self.mix <= 1e-5 {
            return;
        }
        let n = frames
            .min(l.len())
            .min(r.len())
            .min(ext_in_l.len())
            .min(ext_in_r.len())
            .min(ext_out_l.len())
            .min(ext_out_r.len());

        for i in 0..n {
            ext_in_l[i] = l[i] as f32;
            ext_in_r[i] = r[i] as f32;
            ext_out_l[i] = 0.0;
            ext_out_r[i] = 0.0;
        }

        let processed = {
            #[cfg(target_arch = "wasm32")]
            {
                unsafe { ext_slot_process(track_id, slot_id, n as u32) != 0 }
            }
            #[cfg(not(target_arch = "wasm32"))]
            {
                unsafe {
                    if let Some(hook) = NATIVE_HOOK {
                        hook(
                            track_id,
                            slot_id,
                            &ext_in_l[..n],
                            &ext_in_r[..n],
                            &mut ext_out_l[..n],
                            &mut ext_out_r[..n],
                        )
                    } else {
                        false
                    }
                }
            }
        };

        if !processed {
            return;
        }

        let out_g = db_to_lin(self.output_db);
        let wet = self.mix;
        let dry = 1.0 - wet;

        for i in 0..n {
            let raw_l = ext_out_l[i] as f64;
            let raw_r = ext_out_r[i] as f64;
            // Mandatory watchdog: NaN/Inf reject + DC block + +18 dBFS brickwall clamp
            let safe_l = if raw_l.is_finite() {
                clamp(self.dc_l.process(raw_l * out_g), -BRICKWALL_AMP, BRICKWALL_AMP)
            } else {
                0.0
            };
            let safe_r = if raw_r.is_finite() {
                clamp(self.dc_r.process(raw_r * out_g), -BRICKWALL_AMP, BRICKWALL_AMP)
            } else {
                0.0
            };
            l[i] = flush_denormal(l[i] * dry + safe_l * wet);
            r[i] = flush_denormal(r[i] * dry + safe_r * wet);
        }
    }

    pub fn release(&mut self) {
        self.dc_l.reset();
        self.dc_r.reset();
    }
}
