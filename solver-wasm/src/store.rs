//! Per-node regrets and strategy sums, as `f32` or as 16-bit integers with one `f32` scale per node
//! (real value = integer · scale). The 16-bit form halves the solver's largest arrays; values are decoded to `f32`
//! for the arithmetic and re-encoded with a fresh scale (the node's largest magnitude) after every update.
//! The `f32` form also keeps every node's current strategy (regret matching on its regrets), refreshed by the update
//! that changes the regrets, so a pass reads it instead of recomputing it; the 16-bit form recomputes it.

use crate::kernels::{self, decode_i16, decode_u16, encode_i16, encode_u16};

/// DCFR discounts for one iteration: positive regrets × dp, negative × dn, strategy sums × ds (0 on a restart)
#[derive(Clone, Copy, Debug)]
pub struct Disc {
    pub dp: f32,
    pub dn: f32,
    pub ds: f32,
}

impl Disc {
    /// DCFR α 1.5, β 0, γ 3 with the strategy sums restarted on powers of 4, as river_cfr.js: the discounts
    /// applied before iteration t is added.
    pub fn at(t: u32) -> Disc {
        if t <= 1 {
            return Disc { dp: 1.0, dn: 1.0, ds: 1.0 };
        }
        let tp = (t - 1) as f64;
        let pa = tp.powf(1.5);
        let reset = t & (t - 1) == 0 && t & 0x5555_5555 != 0;
        Disc { dp: (pa / (pa + 1.0)) as f32, dn: 0.5, ds: if reset { 0.0 } else { (tp / t as f64).powi(3) as f32 } }
    }
}

#[derive(Clone)]
pub enum Store {
    /// r regrets, s strategy sums, c current strategies (always regret matching on r)
    F32 { r: Vec<f32>, s: Vec<f32>, c: Vec<f32> },
    I16 { r: Vec<i16>, s: Vec<u16>, rsc: Vec<f32>, ssc: Vec<f32> },
}

/// One decision node's place in a store
#[derive(Clone, Copy)]
pub struct Slot {
    pub off: usize,
    pub di: usize,
    pub k: usize,
    pub n: usize,
}

impl Store {
    /// `ks`: every decision node's (offset, action count), to start the f32 form's current strategies uniform
    pub fn new(size: usize, ndec: usize, compressed: bool, ks: &[(usize, usize)], n: usize) -> Store {
        if compressed {
            Store::I16 { r: vec![0; size], s: vec![0; size], rsc: vec![0.0; ndec], ssc: vec![0.0; ndec] }
        } else {
            let mut c = vec![0.0; size];
            for &(off, k) in ks {
                c[off..off + k * n].fill(1.0 / k as f32);
            }
            Store::F32 { r: vec![0.0; size], s: vec![0.0; size], c }
        }
    }

    /// The node's current strategy when the store keeps it (the f32 form)
    pub fn current(&self, x: Slot) -> Option<&[f32]> {
        match self {
            Store::F32 { c, .. } => Some(&c[x.off..x.off + x.k * x.n]),
            Store::I16 { .. } => None,
        }
    }

    pub fn bytes(&self) -> usize {
        match self {
            Store::F32 { r, s, c } => 4 * (r.len() + s.len() + c.len()),
            Store::I16 { r, s, rsc, ssc } => 2 * (r.len() + s.len()) + 4 * (rsc.len() + ssc.len()),
        }
    }

    /// The node's current strategy (regret matching) into `st` (k · n); `sum` is scratch (2n).
    pub fn strategy(&self, x: Slot, st: &mut [f32], sum: &mut [f32]) {
        let len = x.k * x.n;
        match self {
            Store::F32 { r, .. } => kernels::regret_match_from(&r[x.off..x.off + len], st, x.k, x.n, sum),
            Store::I16 { r, rsc, .. } => {
                decode_i16(&mut st[..len], &r[x.off..x.off + len], rsc[x.di]);
                kernels::regret_match(st, x.k, x.n, sum);
            }
        }
    }

    /// The node's average strategy into `out` (k · n): the strategy sums normalised; a hand whose sums are all zero
    /// (it never reached the node) takes its current strategy. `cur` (k · n) and `sum` (2n) are scratch.
    pub fn average(&self, x: Slot, out: &mut [f32], cur: &mut [f32], sum: &mut [f32]) {
        let (k, n) = (x.k, x.n);
        let len = k * n;
        self.strategy(x, cur, sum);
        match self {
            Store::F32 { s, .. } => out[..len].copy_from_slice(&s[x.off..x.off + len]),
            Store::I16 { s, ssc, .. } => decode_u16(&mut out[..len], &s[x.off..x.off + len], ssc[x.di]),
        }
        let sum = &mut sum[..n];
        sum.fill(0.0);
        for a in 0..k {
            kernels::add(sum, &out[a * n..(a + 1) * n]);
        }
        for a in 0..k {
            let o = &mut out[a * n..(a + 1) * n];
            let c = &cur[a * n..(a + 1) * n];
            for i in 0..n {
                let t = sum[i];
                o[i] = if t > 0.0 { o[i] / t } else { c[i] };
            }
        }
    }

    /// DCFR update of one decision node, with its value: `v[a]` is action a's values (n), `reach` the player's own
    /// reach at the node (n), and `out` (n) receives the node's value under the strategy played. The f32 form takes that
    /// strategy from its current strategies and refreshes them in the same sweep; the 16-bit form takes it from `st`
    /// (k · n) and uses `tmp` (k · n) as scratch to decode, update and re-encode the node with fresh scales.
    #[allow(clippy::too_many_arguments)]
    pub fn update(&mut self, x: Slot, st: &[f32], v: &[&[f32]], out: &mut [f32], reach: &[f32], d: &Disc, tmp: &mut [f32]) {
        let (k, n, off) = (x.k, x.n, x.off);
        let len = k * n;
        match self {
            Store::F32 { r, s, c } => {
                let mut rr = kernels::rows_of_mut(&mut r[off..off + len], k, n);
                let mut sr = kernels::rows_of_mut(&mut s[off..off + len], k, n);
                let mut cr = kernels::rows_of_mut(&mut c[off..off + len], k, n);
                kernels::update_fused(&mut rr[..k], &mut sr[..k], &mut cr[..k], v, &mut out[..n], reach, d.dp, d.dn, d.ds);
            }
            Store::I16 { r, s, rsc, ssc } => {
                let out = &mut out[..n];
                kernels::weighted_sum(out, &kernels::rows_of(st, k, n, 0, n)[..k], v);
                let t = &mut tmp[..len];
                decode_i16(t, &r[off..off + len], rsc[x.di]);
                for a in 0..k {
                    kernels::update_regret(&mut t[a * n..(a + 1) * n], v[a], out, d.dp, d.dn);
                }
                rsc[x.di] = encode_i16(&mut r[off..off + len], t);
                decode_u16(t, &s[off..off + len], ssc[x.di]);
                for a in 0..k {
                    kernels::update_sum(&mut t[a * n..(a + 1) * n], reach, &st[a * n..(a + 1) * n], d.ds);
                }
                ssc[x.di] = encode_u16(&mut s[off..off + len], t);
            }
        }
    }
}
