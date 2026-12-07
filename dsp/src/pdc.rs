use crate::math::flush_denormal;
use core::f64::consts::PI;

/// Stereo integer delay line with 8ms equal-power cosine crossfade on latency changes.
#[derive(Clone, Debug)]
pub struct CompLine {
    buf_l: Vec<f64>,
    buf_r: Vec<f64>,
    write: usize,
    cur_delay: usize,
    prev_delay: usize,
    xfade_pos: usize,
    xfade_len: usize,
}

impl CompLine {
    pub fn new() -> Self {
        Self {
            buf_l: Vec::new(),
            buf_r: Vec::new(),
            write: 0,
            cur_delay: 0,
            prev_delay: 0,
            xfade_pos: 0,
            xfade_len: 0,
        }
    }

    pub fn set_delay(&mut self, delay_samples: usize, sample_rate: f64) {
        if delay_samples == self.cur_delay {
            return;
        }
        let max_d = delay_samples.max(self.cur_delay);
        if max_d > 0 {
            let needed = (max_d + 4).next_power_of_two();
            if self.buf_l.len() < needed {
                self.buf_l.resize(needed, 0.0);
                self.buf_r.resize(needed, 0.0);
                self.buf_l.fill(0.0);
                self.buf_r.fill(0.0);
                self.write = 0;
            }
        }
        self.prev_delay = self.cur_delay;
        self.cur_delay = delay_samples;
        self.xfade_len = ((sample_rate * 0.008).round() as usize).max(16);
        self.xfade_pos = 0;
    }

    #[inline(always)]
    pub fn delay(&self) -> usize {
        self.cur_delay
    }

    pub fn clear_and_shrink(&mut self) {
        self.buf_l.clear();
        self.buf_l.shrink_to_fit();
        self.buf_r.clear();
        self.buf_r.shrink_to_fit();
        self.write = 0;
        self.cur_delay = 0;
        self.prev_delay = 0;
        self.xfade_pos = 0;
        self.xfade_len = 0;
    }

    pub fn process_in_place(&mut self, l: &mut [f64], r: &mut [f64], frames: usize) {
        if self.cur_delay == 0 && self.xfade_pos >= self.xfade_len {
            return;
        }
        let len = self.buf_l.len();
        if len == 0 {
            return;
        }
        let mask = len - 1;
        let n = frames.min(l.len()).min(r.len());
        for i in 0..n {
            let in_l = flush_denormal(l[i]);
            let in_r = flush_denormal(r[i]);
            self.buf_l[self.write] = in_l;
            self.buf_r[self.write] = in_r;

            let idx_cur = self.write.wrapping_sub(self.cur_delay) & mask;
            let mut out_l = self.buf_l[idx_cur];
            let mut out_r = self.buf_r[idx_cur];

            if self.xfade_pos < self.xfade_len {
                let idx_prev = self.write.wrapping_sub(self.prev_delay) & mask;
                let prev_l = self.buf_l[idx_prev];
                let prev_r = self.buf_r[idx_prev];
                let t = (self.xfade_pos as f64) / (self.xfade_len as f64);
                let g_new = (t * PI * 0.5).sin();
                let g_old = (t * PI * 0.5).cos();
                out_l = prev_l * g_old + out_l * g_new;
                out_r = prev_r * g_old + out_r * g_new;
                self.xfade_pos += 1;
            }

            l[i] = out_l;
            r[i] = out_r;
            self.write = (self.write + 1) & mask;
        }
    }
}

/// Topological DAG latency plan computed by Kahn's algorithm.
#[derive(Default, Debug)]
pub struct Plan {
    pub order: Vec<usize>,
    pub d_in: Vec<usize>,
    pub d_out: Vec<usize>,
    pub edge_delay: Vec<usize>, // delay appended after track `u` before summing into its out_bus
    pub total_pdc: usize,
}

impl Plan {
    pub fn new() -> Self {
        Self::default()
    }

    /// Recompute exact topological order & integer PDC delays.
    /// `node_count`: number of tracks (index 0 is always master).
    /// `out_bus`: destination track index for each track (master points to 0 / self).
    /// `node_latency`: intrinsic device-chain latency in samples for each track.
    /// `aux_a`, `aux_b`: optional aux bus track indices.
    /// `has_send_a`, `has_send_b`: whether track sends to aux A / aux B.
    pub fn recompute(
        &mut self,
        node_count: usize,
        out_bus: &[usize],
        node_latency: &[usize],
        aux_a: Option<usize>,
        aux_b: Option<usize>,
        has_send_a: &[bool],
        has_send_b: &[bool],
    ) {
        self.order.clear();
        self.d_in.clear();
        self.d_out.clear();
        self.edge_delay.clear();
        self.d_in.resize(node_count, 0);
        self.d_out.resize(node_count, 0);
        self.edge_delay.resize(node_count, 0);

        if node_count == 0 {
            self.total_pdc = 0;
            return;
        }

        // Compute in-degrees for DAG edges (u -> v, skipping self-loops and cycles)
        let mut indeg = vec![0usize; node_count];
        for u in 1..node_count {
            let dst = out_bus.get(u).copied().unwrap_or(0);
            if dst < node_count && dst != u {
                indeg[dst] += 1;
            }
            if let Some(a) = aux_a {
                if has_send_a.get(u).copied().unwrap_or(false) && a < node_count && a != u && a != dst {
                    indeg[a] += 1;
                }
            }
            if let Some(b) = aux_b {
                if has_send_b.get(u).copied().unwrap_or(false)
                    && b < node_count
                    && b != u
                    && b != dst
                    && Some(b) != aux_a
                {
                    indeg[b] += 1;
                }
            }
        }

        // Kahn's queue
        let mut queue: Vec<usize> = Vec::with_capacity(node_count);
        for (i, &deg) in indeg.iter().enumerate() {
            if deg == 0 {
                queue.push(i);
            }
        }

        let mut head = 0;
        while head < queue.len() {
            let u = queue[head];
            head += 1;
            self.order.push(u);

            let lat_u = node_latency.get(u).copied().unwrap_or(0);
            self.d_out[u] = self.d_in[u] + lat_u;

            if u == 0 {
                continue;
            }

            let dst = out_bus.get(u).copied().unwrap_or(0);
            if dst < node_count && dst != u {
                if self.d_out[u] > self.d_in[dst] {
                    self.d_in[dst] = self.d_out[u];
                }
                indeg[dst] = indeg[dst].saturating_sub(1);
                if indeg[dst] == 0 {
                    queue.push(dst);
                }
            }
            if let Some(a) = aux_a {
                if has_send_a.get(u).copied().unwrap_or(false) && a < node_count && a != u && a != dst {
                    if self.d_out[u] > self.d_in[a] {
                        self.d_in[a] = self.d_out[u];
                    }
                    indeg[a] = indeg[a].saturating_sub(1);
                    if indeg[a] == 0 {
                        queue.push(a);
                    }
                }
            }
            if let Some(b) = aux_b {
                if has_send_b.get(u).copied().unwrap_or(false)
                    && b < node_count
                    && b != u
                    && b != dst
                    && Some(b) != aux_a
                {
                    if self.d_out[u] > self.d_in[b] {
                        self.d_in[b] = self.d_out[u];
                    }
                    indeg[b] = indeg[b].saturating_sub(1);
                    if indeg[b] == 0 {
                        queue.push(b);
                    }
                }
            }
        }

        // Cycle safety fallback: append any remaining nodes before master
        if self.order.len() < node_count {
            for i in 1..node_count {
                if !self.order.contains(&i) {
                    self.d_out[i] = self.d_in[i] + node_latency.get(i).copied().unwrap_or(0);
                    self.order.push(i);
                }
            }
            if !self.order.contains(&0) {
                let max_child = (1..node_count).map(|i| self.d_out[i]).max().unwrap_or(0);
                self.d_in[0] = max_child;
                self.d_out[0] = self.d_in[0] + node_latency.first().copied().unwrap_or(0);
                self.order.push(0);
            }
        }

        // Compute integer compensation delay on every edge u -> out_bus[u]
        for u in 1..node_count {
            let dst = out_bus.get(u).copied().unwrap_or(0);
            if dst < node_count && dst != u {
                self.edge_delay[u] = self.d_in[dst].saturating_sub(self.d_out[u]);
            }
        }

        self.total_pdc = self.d_out[0];
    }

    pub fn clear_and_shrink(&mut self) {
        self.order.clear();
        self.order.shrink_to_fit();
        self.d_in.clear();
        self.d_in.shrink_to_fit();
        self.d_out.clear();
        self.d_out.shrink_to_fit();
        self.edge_delay.clear();
        self.edge_delay.shrink_to_fit();
        self.total_pdc = 0;
    }
}
