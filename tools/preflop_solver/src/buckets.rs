//! Per-flop postflop abstraction: for every turn and river of a flop, each combo's hand strength against a uniform
//! random hand, and its bucket. Flop and turn buckets cross an expected-strength quantile (equal shares of the valid
//! combos) with a draw flag (expected strength at the river more than `draw` above the strength now); river buckets
//! are strength quantiles. Showdown order (combos sorted by hand value) is kept for every river board.
use crate::cards::{combos, NC};
use crate::eval::eval;
use crate::flops::Flop;
use rayon::prelude::*;

pub const NV: usize = 1081; // combos left on a five-card board
pub const NP: usize = 1176; // turn-river pairs of the 49 cards left after a flop

#[derive(Clone, Debug)]
pub struct BucketCfg { pub flop_e: usize, pub turn_e: usize, pub river: usize, pub draw: f64 }
impl Default for BucketCfg { fn default() -> Self { BucketCfg { flop_e: 8, turn_e: 8, river: 10, draw: 0.08 } } }
impl BucketCfg {
    pub fn n(&self, street: u8) -> usize { match street { 1 => self.flop_e * 2, 2 => self.turn_e * 2, _ => self.river } }
}

pub struct FlopData {
    pub cards: [u8; 3],
    pub weight: f64,
    pub mask: u64,
    pub rest: Vec<u8>,
    /// rest index pair (t, r), t != r → river board index (unordered)
    pub pidx: Vec<u16>,
    pub flop_b: Vec<u8>,
    pub turn_b: Vec<u8>,
    pub river_b: Vec<u8>,
    pub sd_order: Vec<u16>,
    pub sd_rank: Vec<u32>,
    /// each combo's expected strength at the river against a uniform hand (its all-in equity on this flop)
    pub ehs: Vec<f64>,
}

/// each listed combo's share of card-disjoint listed combos it beats (ties half), listed combos sorted by value
pub fn strength(order: &[u16], rank: &[u32], out: &mut [f64]) {
    let cb = combos();
    let n = order.len();
    let mut card_tot = [0f64; 52];
    for &k in order { card_tot[cb.a[k as usize] as usize] += 1.0; card_tot[cb.b[k as usize] as usize] += 1.0; }
    let total = n as f64;
    let (mut cum, mut cum_card) = (0f64, [0f64; 52]);
    let mut s = 0;
    while s < n {
        let mut e = s + 1;
        while e < n && rank[e] == rank[s] { e += 1; }
        let mut gcard = [0f64; 52];
        for g in s..e { let k = order[g] as usize; gcard[cb.a[k] as usize] += 1.0; gcard[cb.b[k] as usize] += 1.0; }
        let gt = (e - s) as f64;
        for g in s..e {
            let k = order[g] as usize; let (a, b) = (cb.a[k] as usize, cb.b[k] as usize);
            let below = cum - cum_card[a] - cum_card[b];
            let tie = gt - gcard[a] - gcard[b] + 1.0;
            let tot = total - card_tot[a] - card_tot[b] + 1.0;
            out[k] = if tot > 0.0 { (below + 0.5 * tie) / tot } else { 0.5 };
        }
        cum += gt;
        for g in s..e { let k = order[g] as usize; cum_card[cb.a[k] as usize] += 1.0; cum_card[cb.b[k] as usize] += 1.0; }
        s = e;
    }
}

fn sorted_valid(board: &[u8]) -> (Vec<u16>, Vec<u32>) {
    let cb = combos();
    let bm: u64 = board.iter().fold(0, |m, &c| m | (1u64 << c));
    let mut v: Vec<(u32, u16)> = Vec::with_capacity(NC);
    let mut cards = [0u8; 7];
    cards[2..2 + board.len()].copy_from_slice(board);
    for k in 0..NC {
        if cb.mask[k] & bm != 0 { continue; }
        cards[0] = cb.a[k]; cards[1] = cb.b[k];
        v.push((eval(&cards[..2 + board.len()]), k as u16));
    }
    v.sort_unstable();
    (v.iter().map(|x| x.1).collect(), v.iter().map(|x| x.0).collect())
}

/// bucket by quantile of `val` over the listed combos (ties broken by combo index), times 2 plus the draw flag
fn quantiles(list: &[u16], val: &[f64], n: usize, out: &mut [u8], flag: Option<(&[f64], f64)>) {
    let mut o: Vec<u16> = list.to_vec();
    o.sort_by(|&x, &y| val[x as usize].partial_cmp(&val[y as usize]).unwrap().then(x.cmp(&y)));
    let m = o.len();
    for (pos, &k) in o.iter().enumerate() {
        let q = (pos * n / m).min(n - 1);
        out[k as usize] = match flag {
            Some((now, thr)) => (q * 2 + (val[k as usize] - now[k as usize] > thr) as usize) as u8,
            None => q as u8,
        };
    }
}

impl FlopData {
    pub fn new(f: &Flop, bc: &BucketCfg) -> FlopData {
        let cb = combos();
        let mask = f.cards.iter().fold(0u64, |m, &c| m | (1u64 << c));
        let rest: Vec<u8> = (0..52u8).filter(|c| mask & (1u64 << c) == 0).collect();
        assert_eq!(rest.len(), 49);
        let mut pidx = vec![u16::MAX; 49 * 49];
        let mut np = 0u16;
        for t in 0..49 { for r in t + 1..49 { pidx[t * 49 + r] = np; pidx[r * 49 + t] = np; np += 1; } }
        // rivers
        let mut sd_order = vec![0u16; NP * NV];
        let mut sd_rank = vec![0u32; NP * NV];
        let mut hs_r = vec![0f64; NP * NC];
        let mut river_b = vec![255u8; NP * NC];
        for t in 0..49 { for r in t + 1..49 {
            let p = pidx[t * 49 + r] as usize;
            let board = [f.cards[0], f.cards[1], f.cards[2], rest[t], rest[r]];
            let (o, rk) = sorted_valid(&board);
            debug_assert_eq!(o.len(), NV);
            strength(&o, &rk, &mut hs_r[p * NC..(p + 1) * NC]);
            quantiles(&o, &hs_r[p * NC..(p + 1) * NC], bc.river, &mut river_b[p * NC..(p + 1) * NC], None);
            sd_order[p * NV..(p + 1) * NV].copy_from_slice(&o);
            sd_rank[p * NV..(p + 1) * NV].copy_from_slice(&rk);
        } }
        // turns
        let mut ehs_t = vec![0f64; 49 * NC];
        let mut turn_b = vec![255u8; 49 * NC];
        let mut now = vec![0f64; NC];
        for t in 0..49 {
            let board = [f.cards[0], f.cards[1], f.cards[2], rest[t]];
            let (o, rk) = sorted_valid(&board);
            strength(&o, &rk, &mut now);
            for &k in &o {
                let k = k as usize; let (mut s, mut c) = (0.0, 0.0);
                for r in 0..49 {
                    if r == t || cb.mask[k] & (1u64 << rest[r]) != 0 { continue; }
                    s += hs_r[pidx[t * 49 + r] as usize * NC + k]; c += 1.0;
                }
                ehs_t[t * NC + k] = s / c;
            }
            quantiles(&o, &ehs_t[t * NC..(t + 1) * NC], bc.turn_e, &mut turn_b[t * NC..(t + 1) * NC], Some((&now, bc.draw)));
        }
        // flop
        let (o, rk) = sorted_valid(&f.cards);
        strength(&o, &rk, &mut now);
        let mut ehs = vec![0f64; NC];
        for &k in &o {
            let k = k as usize; let (mut s, mut c) = (0.0, 0.0);
            for t in 0..49 { if cb.mask[k] & (1u64 << rest[t]) != 0 { continue; } s += ehs_t[t * NC + k]; c += 1.0; }
            ehs[k] = s / c;
        }
        let mut flop_b = vec![255u8; NC];
        quantiles(&o, &ehs, bc.flop_e, &mut flop_b, Some((&now, bc.draw)));
        FlopData { cards: f.cards, weight: f.weight, mask, rest, pidx, flop_b, turn_b, river_b, sd_order, sd_rank, ehs }
    }
    pub fn bytes(&self) -> usize {
        self.pidx.len() * 2 + self.flop_b.len() + self.turn_b.len() + self.river_b.len() + self.sd_order.len() * 2 + self.sd_rank.len() * 4
    }
}

pub fn build_all(flops: &[Flop], bc: &BucketCfg) -> Vec<FlopData> { flops.par_iter().map(|f| FlopData::new(f, bc)).collect() }

/// one sampled board: a flop of the subset and a turn and river from the 49 cards left
#[derive(Clone, Copy, Debug)]
pub struct Board { pub f: usize, pub t: usize, pub r: usize, pub p: usize, pub mask: u64, pub w: f64 }

impl Board {
    pub fn new(fd: &[FlopData], f: usize, t: usize, r: usize, w: f64) -> Board {
        let d = &fd[f];
        Board { f, t, r, p: d.pidx[t * 49 + r] as usize, mask: d.mask | (1u64 << d.rest[t]) | (1u64 << d.rest[r]), w }
    }
    pub fn sample(fd: &[FlopData], rng: &mut crate::cards::Rng, w: f64) -> Board {
        let x = rng.f64();
        let mut acc = 0.0; let mut f = fd.len() - 1;
        for (i, d) in fd.iter().enumerate() { acc += d.weight; if x < acc { f = i; break; } }
        let t = rng.below(49);
        let mut r = rng.below(48); if r >= t { r += 1; }
        Board::new(fd, f, t, r, w)
    }
}

/// Calibrates the subset's weights so a checked-down flop pays every class its exact all-in equity against a uniform
/// hand: exponentiated-gradient descent on the weights (they stay positive and sum to 1) of the combo-weighted squared
/// error over the 169 classes, with a pull toward the stratified weights so no flop takes over. Returns the mean and
/// worst absolute equity error (in equity points) before and after.
pub fn calibrate(fd: &mut [FlopData], eq: &[f64]) -> ([f64; 2], [f64; 2]) {
    use crate::cards::NCL;
    let cb = combos();
    if fd.is_empty() { return ([0.0; 2], [0.0; 2]); }
    // exact equity of each class against a uniform card-disjoint hand
    let mut target = vec![0.0; NCL];
    for c in 0..NCL {
        let (mut e, mut w) = (0.0, 0.0);
        for d in 0..NCL {
            let n = cb.of_class[c].iter().map(|&i| cb.of_class[d].iter().filter(|&&j| cb.mask[i as usize] & cb.mask[j as usize] == 0).count()).sum::<usize>() as f64;
            e += n * eq[c * NCL + d]; w += n;
        }
        target[c] = e / w;
    }
    // each flop's class equity (mean over the class's combos the flop leaves) and the combos it leaves
    let nf = fd.len();
    let mut ef = vec![0.0; nf * NCL];
    let mut nv = vec![0.0; nf * NCL];
    for (f, d) in fd.iter().enumerate() {
        for c in 0..NCL {
            let (mut s, mut n) = (0.0, 0.0);
            for &k in &cb.of_class[c] { if cb.mask[k as usize] & d.mask == 0 { s += d.ehs[k as usize]; n += 1.0; } }
            ef[f * NCL + c] = if n > 0.0 { s / n } else { target[c] }; nv[f * NCL + c] = n;
        }
    }
    let size: Vec<f64> = (0..NCL).map(|c| cb.of_class[c].len() as f64).collect();
    let pred = |w: &[f64]| -> Vec<f64> { (0..NCL).map(|c| {
        let (mut s, mut n) = (0.0, 0.0);
        for f in 0..nf { let x = w[f] * nv[f * NCL + c]; s += x * ef[f * NCL + c]; n += x; }
        if n > 0.0 { s / n } else { target[c] } }).collect() };
    let err = |p: &[f64]| { let e: Vec<f64> = (0..NCL).map(|c| (p[c] - target[c]).abs()).collect(); [e.iter().sum::<f64>() / NCL as f64, e.iter().cloned().fold(0.0, f64::max)] };
    let w0: Vec<f64> = fd.iter().map(|d| d.weight).collect();
    let before = err(&pred(&w0));
    let mut w = w0.clone();
    let (eta, lambda) = (0.03, 5e-5);
    for it in 0..20000 {
        let eta = eta / (1.0 + it as f64 / 5000.0);
        let p = pred(&w);
        let mut g = vec![0.0; nf];
        for c in 0..NCL {
            let n: f64 = (0..nf).map(|f| w[f] * nv[f * NCL + c]).sum();
            if n <= 0.0 { continue; }
            let r = size[c] * 2.0 * (p[c] - target[c]);
            for f in 0..nf { g[f] += r * nv[f * NCL + c] * (ef[f * NCL + c] - p[c]) / n; }
        }
        for f in 0..nf { g[f] += lambda * ((w[f] / w0[f]).ln() + 1.0); }
        let gm = g.iter().fold(0f64, |m, x| m.max(x.abs()));
        if !(gm > 0.0) { break; }
        for f in 0..nf { w[f] *= (-eta * g[f] / gm).exp(); }
        let s: f64 = w.iter().sum();
        for x in w.iter_mut() { *x /= s; }
    }
    let after = err(&pred(&w));
    for (d, x) in fd.iter_mut().zip(&w) { d.weight = *x; }
    (before, after)
}
