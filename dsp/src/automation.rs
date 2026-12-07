use crate::math::clamp;

/// Automation target identifiers for sample-accurate parameter lanes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Target {
    Volume = 0,
    Pan = 1,
    TrimDb = 2,
    HpfHz = 3,
    Width = 4,
    SendA = 5,
    SendB = 6,
    DeviceParam = 7,
}

impl Target {
    pub fn from_u32(v: u32) -> Self {
        match v {
            0 => Self::Volume,
            1 => Self::Pan,
            2 => Self::TrimDb,
            3 => Self::HpfHz,
            4 => Self::Width,
            5 => Self::SendA,
            6 => Self::SendB,
            _ => Self::DeviceParam,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Point {
    pub time_sec: f64,
    pub value: f64,
    pub curve: f64, // 0.0 = linear, >0 = ease-out / exp, <0 = ease-in / log
}

#[derive(Clone, Debug)]
pub struct Lane {
    pub target: Target,
    pub slot_idx: u32,
    pub param_id: u32,
    pub enabled: bool,
    pub points: Vec<Point>,
}

impl Lane {
    pub fn new(target: Target, slot_idx: u32, param_id: u32) -> Self {
        Self {
            target,
            slot_idx,
            param_id,
            enabled: true,
            points: Vec::new(),
        }
    }

    pub fn add_point(&mut self, time_sec: f64, value: f64, curve: f64) {
        let pt = Point {
            time_sec: time_sec.max(0.0),
            value,
            curve: clamp(curve, -4.0, 4.0),
        };
        // Replace existing point within 1ms or insert sorted
        if let Some(existing) = self
            .points
            .iter_mut()
            .find(|p| (p.time_sec - pt.time_sec).abs() < 1e-3)
        {
            *existing = pt;
        } else {
            let pos = self
                .points
                .binary_search_by(|p| {
                    p.time_sec
                        .partial_cmp(&pt.time_sec)
                        .unwrap_or(core::cmp::Ordering::Equal)
                })
                .unwrap_or_else(|e| e);
            self.points.insert(pos, pt);
        }
    }

    /// Sample-accurate O(log N) evaluation at `t_sec`.
    #[inline]
    pub fn eval(&self, t_sec: f64) -> Option<f64> {
        if !self.enabled || self.points.is_empty() {
            return None;
        }
        let n = self.points.len();
        if n == 1 || t_sec <= self.points[0].time_sec {
            return Some(self.points[0].value);
        }
        if t_sec >= self.points[n - 1].time_sec {
            return Some(self.points[n - 1].value);
        }
        let idx = self
            .points
            .partition_point(|p| p.time_sec <= t_sec)
            .saturating_sub(1);
        let a = self.points[idx];
        let b = self.points[(idx + 1).min(n - 1)];
        let span = (b.time_sec - a.time_sec).max(1e-9);
        let mut frac = clamp((t_sec - a.time_sec) / span, 0.0, 1.0);
        if a.curve.abs() > 1e-4 {
            let power = 2.0_f64.powf(a.curve);
            frac = frac.powf(power);
        }
        Some(a.value + (b.value - a.value) * frac)
    }

    pub fn clear_and_shrink(&mut self) {
        self.points.clear();
        self.points.shrink_to_fit();
    }
}
