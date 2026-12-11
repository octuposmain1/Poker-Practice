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
    /// range-aware turn and river buckets (empty until `rebucket`): one table per pot type and pair slot,
    /// index `ptype * 2 + slot`
    pub rflop: Vec<Vec<u8>>,
    pub rturn: Vec<Vec<u8>>,
    pub rriver: Vec<Vec<u8>>,
}

/// Reference ranges for range-aware buckets: combo weights by pot type (0 single-raised or limped, 1 3-bet or more)
/// and pair slot (0 the opener, 1 the other player), from a pilot solve
#[derive(Clone, Debug)]
pub struct RefRanges { pub w: [[Vec<f64>; 2]; 2] }

/// each listed combo's weighted share of the card-disjoint listed combos it beats (ties half), weights `w`
pub fn strength_w(order: &[u16], rank: &[u32], w: &[f64], out: &mut [f64]) {
    let cb = combos();
    let n = order.len();
    let mut card_tot = [0f64; 52];
    let mut total = 0.0;
    for &k in order { let x = w[k as usize]; total += x; card_tot[cb.a[k as usize] as usize] += x; card_tot[cb.b[k as usize] as usize] += x; }
    let (mut cum, mut cum_card) = (0f64, [0f64; 52]);
    let mut s = 0;
    while s < n {
        let mut e = s + 1;
        while e < n && rank[e] == rank[s] { e += 1; }
        let (mut gt, mut gcard) = (0f64, [0f64; 52]);
        for g in s..e { let k = order[g] as usize; let x = w[k]; gt += x; gcard[cb.a[k] as usize] += x; gcard[cb.b[k] as usize] += x; }
        for g in s..e {
            let k = order[g] as usize; let (a, b) = (cb.a[k] as usize, cb.b[k] as usize);
            let below = cum - cum_card[a] - cum_card[b];
            let tie = gt - gcard[a] - gcard[b] + w[k];
            let tot = total - card_tot[a] - card_tot[b] + w[k];
            out[k] = if tot > 1e-12 { ((below + 0.5 * tie) / tot).clamp(0.0, 1.0) } else { 0.5 };
        }
        cum += gt;
        for g in s..e { let k = order[g] as usize; cum_card[cb.a[k] as usize] += w[k]; cum_card[cb.b[k] as usize] += w[k]; }
        s = e;
    }
}

/// `n` own-weighted quantiles of `e`, each split in two at the own-weighted median of `sd` (bucket = level * 2 + upper)
fn split2(list: &[u16], e: &[f64], sd: &[f64], own: &[f64], n: usize, out: &mut [u8]) {
    let mut lvl = vec![0u8; out.len()];
    wquantiles(list, e, own, n, &mut lvl);
    for q in 0..n as u8 {
        let mut m: Vec<u16> = list.iter().cloned().filter(|&k| lvl[k as usize] == q).collect();
        if m.is_empty() { continue; }
        m.sort_by(|&x, &y| sd[x as usize].partial_cmp(&sd[y as usize]).unwrap().then(x.cmp(&y)));
        let tot: f64 = m.iter().map(|&k| own[k as usize] + 1e-9).sum();
        let mut acc = 0.0;
        for &k in &m {
            let x = own[k as usize] + 1e-9;
            out[k as usize] = q * 2 + ((acc + 0.5 * x) / tot >= 0.5) as u8;
            acc += x;
        }
    }
}

/// bucket by quantile of `val`, each combo counting by `own` (plus a small floor so hands outside the range still
/// spread over the buckets); ties broken by combo index
fn wquantiles(list: &[u16], val: &[f64], own: &[f64], n: usize, out: &mut [u8]) {
    let mut o: Vec<u16> = list.to_vec();
    o.sort_by(|&x, &y| val[x as usize].partial_cmp(&val[y as usize]).unwrap().then(x.cmp(&y)));
    let mean = list.iter().map(|&k| own[k as usize]).sum::<f64>() / list.len().max(1) as f64;
    let eps = 0.05 * mean.max(1e-12);
    let tot: f64 = list.iter().map(|&k| own[k as usize] + eps).sum();
    let mut acc = 0.0;
    for &k in &o {
        let x = own[k as usize] + eps;
        let q = (((acc + 0.5 * x) / tot) * n as f64) as usize;
        out[k as usize] = q.min(n - 1) as u8;
        acc += x;
    }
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
        FlopData { cards: f.cards, weight: f.weight, mask, rest, pidx, flop_b, turn_b, river_b, sd_order, sd_rank, ehs, rflop: vec![], rturn: vec![], rriver: vec![] }
    }
    pub fn bytes(&self) -> usize {
        self.pidx.len() * 2 + self.flop_b.len() + self.turn_b.len() + self.river_b.len() + self.sd_order.len() * 2 + self.sd_rank.len() * 4
            + self.rflop.iter().chain(&self.rturn).chain(&self.rriver).map(|t| t.len()).sum::<usize>()
    }

    /// Range-aware turn and river buckets for each pot type and pair slot. River: strength against the opponent's
    /// reference range, in quantiles weighted by the player's own range. Turn: expected river strength against that
    /// range in `turn_e` own-weighted quantiles, each split by potential (the spread of its river strength over the
    /// rivers) at the own-weighted median of the level.
    pub fn rebucket(&mut self, rr: &RefRanges, bc: &BucketCfg) {
        let cb = combos();
        self.rflop.clear(); self.rturn.clear(); self.rriver.clear();
        let mut hs = vec![0f64; NP * NC];
        for tbl in 0..4 {
            let (pt, slot) = (tbl / 2, tbl % 2);
            let (own, opp) = (&rr.w[pt][slot], &rr.w[pt][1 - slot]);
            let mut river_b = vec![255u8; NP * NC];
            for p in 0..NP {
                let (o, rk) = (&self.sd_order[p * NV..(p + 1) * NV], &self.sd_rank[p * NV..(p + 1) * NV]);
                strength_w(o, rk, opp, &mut hs[p * NC..(p + 1) * NC]);
                wquantiles(o, &hs[p * NC..(p + 1) * NC], own, bc.river, &mut river_b[p * NC..(p + 1) * NC]);
            }
            let mut turn_b = vec![255u8; 49 * NC];
            let (mut e, mut sd) = (vec![0f64; NC], vec![0f64; NC]);
            let (mut fe1, mut fe2, mut fc) = (vec![0f64; NC], vec![0f64; NC], vec![0f64; NC]);
            for t in 0..49 {
                let tm = self.mask | (1u64 << self.rest[t]);
                let list: Vec<u16> = (0..NC as u16).filter(|&k| cb.mask[k as usize] & tm == 0).collect();
                for &k in &list {
                    let k = k as usize; let (mut s1, mut s2, mut c) = (0.0, 0.0, 0.0);
                    for r in 0..49 {
                        if r == t || cb.mask[k] & (1u64 << self.rest[r]) != 0 { continue; }
                        let x = hs[self.pidx[t * 49 + r] as usize * NC + k]; s1 += x; s2 += x * x; c += 1.0;
                    }
                    e[k] = s1 / c; sd[k] = (s2 / c - e[k] * e[k]).max(0.0).sqrt();
                    fe1[k] += e[k]; fe2[k] += e[k] * e[k]; fc[k] += 1.0;
                }
                split2(&list, &e, &sd, own, bc.turn_e, &mut turn_b[t * NC..(t + 1) * NC]);
            }
            // flop: expected turn strength against the range, split by its spread over the turns
            let flist: Vec<u16> = (0..NC as u16).filter(|&k| cb.mask[k as usize] & self.mask == 0).collect();
            for &k in &flist { let k = k as usize; e[k] = fe1[k] / fc[k]; sd[k] = (fe2[k] / fc[k] - e[k] * e[k]).max(0.0).sqrt(); }
            let mut flop_b = vec![255u8; NC];
            split2(&flist, &e, &sd, own, bc.flop_e, &mut flop_b);
            self.rflop.push(flop_b); self.rturn.push(turn_b); self.rriver.push(river_b);
        }
    }
}

pub fn build_all(flops: &[Flop], bc: &BucketCfg) -> Vec<FlopData> { flops.par_iter().map(|f| FlopData::new(f, bc)).collect() }

/// range-aware buckets on every flop (in parallel; each flop's tables depend only on its cards and the ranges)
pub fn rebucket_all(fd: &mut [FlopData], rr: &RefRanges, bc: &BucketCfg) { fd.par_iter_mut().for_each(|d| d.rebucket(rr, bc)); }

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

/// the smallest weight a flop keeps after calibration, as a share of an equal weight (1 / flops)
pub const FLOOR: f64 = 0.25;

/// Calibrates the subset's weights so a checked-down flop pays every class its exact all-in equity against a uniform
/// hand: exponentiated-gradient descent on the weights (they stay positive and sum to 1) of the combo-weighted squared
/// error over the 169 classes, with a pull toward the stratified weights so no flop takes over, and a floor of FLOOR / n
/// under every weight. Returns the mean and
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
    // every flop keeps at least FLOOR of an equal share, so none is computed for nothing and no combo's card-removal
    // factor (1 / the weight of the flops it fits) blows up on a small subset
    let floor = FLOOR / nf as f64;
    let clamp = |w: &mut Vec<f64>| {
        for _ in 0..50 {
            let mut done = true;
            for x in w.iter_mut() { if *x < floor { *x = floor; done = false; } }
            let s: f64 = w.iter().sum();
            for x in w.iter_mut() { *x /= s; }
            if done { break; }
        }
    };
    let before = err(&pred(&fd.iter().map(|d| d.weight).collect::<Vec<f64>>()));
    let mut w0: Vec<f64> = fd.iter().map(|d| d.weight).collect();
    clamp(&mut w0);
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
        clamp(&mut w);
    }
    let after = err(&pred(&w));
    for (d, x) in fd.iter_mut().zip(&w) { d.weight = *x; }
    (before, after)
}
