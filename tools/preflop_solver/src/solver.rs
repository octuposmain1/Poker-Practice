//! Discounted CFR (alpha 1.5, beta 0, gamma 2, alternating updates) on range vectors over the 1,326 combos, with
//! public-chance sampling of the board: every iteration samples `boards` boards (a flop of the weighted subset, then a
//! uniform turn and river) shared by all flop leaves; preflop is exact. Preflop infosets are the 169 classes; postflop
//! infosets are (node, bucket). Values are in big blinds from the start of the hand (antes and blinds included), so a
//! fold's value is minus what the player has put in, and EV relative to folding is value(action) - value(fold).
//!
//! Card removal against the board: a board must miss both players' cards. The flop subset is not uniform, so each
//! combo i carries a weight f_i = 1 / P(a subset flop misses i), and a pair (i, j) on a board the weight K f_i f_j,
//! with K chosen so a uniform flop distribution gets exactly 1 / P(board misses both hands). The weight is a product,
//! so it is the same seen from either player, and the game stays exactly zero-sum (less the rake).
use crate::buckets::{Board, FlopData, NV};
use crate::cards::{combos, Rng, NC, NCL};
use crate::tree::{Kind, Node, Tree};
use rayon::prelude::*;
use std::collections::HashMap;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode { Train, Eval, Br, BrAbs, Rake }

#[derive(Clone, Debug)]
pub struct Opts { pub iters: usize, pub boards: usize, pub eval_per_flop: usize, pub seed: u64, pub check_every: usize, pub verbose: bool, pub full_br: bool }
impl Default for Opts { fn default() -> Self { Opts { iters: 2000, boards: 8, eval_per_flop: 16, seed: 1, check_every: 0, verbose: false, full_br: false } } }

pub struct Solver<'a> {
    pub tree: &'a Tree,
    pub fd: &'a [FlopData],
    pub eq: &'a [f64],
    pub regret: Vec<f64>,
    pub ssum: Vec<f64>,
    pub fcor: Vec<f64>,
    pub kconst: f64,
    pub opts: Opts,
    pub iter: usize,
    pub captures: HashMap<usize, (Vec<Vec<f64>>, Vec<f64>)>,
    pub history: Vec<(usize, f64)>,
}

fn choose(n: f64, k: f64) -> f64 { let mut r = 1.0; for i in 0..k as usize { r *= (n - i as f64) / (i as f64 + 1.0); } r }

/// opponent reach sums: total and per card
#[inline]
fn sums(opp: &[f64]) -> (f64, [f64; 52]) {
    let cb = combos();
    let (mut t, mut c) = (0.0, [0f64; 52]);
    for k in 0..NC { let x = opp[k]; if x != 0.0 { t += x; c[cb.a[k] as usize] += x; c[cb.b[k] as usize] += x; } }
    (t, c)
}
#[inline]
fn disjoint(k: usize, opp: &[f64], t: f64, c: &[f64; 52]) -> f64 {
    let cb = combos();
    t - c[cb.a[k] as usize] - c[cb.b[k] as usize] + opp[k]
}

impl<'a> Solver<'a> {
    pub fn new(tree: &'a Tree, fd: &'a [FlopData], eq: &'a [f64], opts: Opts) -> Solver<'a> {
        let cb = combos();
        let mut fcor = vec![1.0; NC];
        if !fd.is_empty() {
            for k in 0..NC {
                let p: f64 = fd.iter().filter(|d| d.mask & cb.mask[k] == 0).map(|d| d.weight).sum();
                fcor[k] = if p > 0.0 { 1.0 / p } else { 0.0 };
            }
        }
        let q1 = choose(50.0, 3.0) / choose(52.0, 3.0);
        let q2 = choose(48.0, 3.0) / choose(52.0, 3.0);
        let r = choose(45.0, 2.0) / choose(49.0, 2.0);
        let kconst = q1 * q1 / (q2 * r);
        Solver { tree, fd, eq, regret: vec![0.0; tree.n_info], ssum: vec![0.0; tree.n_info], fcor, kconst, opts, iter: 0, captures: HashMap::new(), history: vec![] }
    }

    /// strategy rows (nb x actions): current (regret matching) or average
    pub fn strat(&self, n: &Node, avg: bool) -> Vec<f64> {
        let na = n.children.len();
        let mut s = vec![0.0; n.nb * na];
        for b in 0..n.nb {
            let base = n.info + b * na;
            let row = &mut s[b * na..(b + 1) * na];
            let mut tot = 0.0;
            if avg { for a in 0..na { row[a] = self.ssum[base + a]; tot += row[a]; } }
            if !(tot > 1e-12) {
                tot = 0.0;
                for a in 0..na { row[a] = self.regret[base + a].max(0.0); tot += row[a]; }
            }
            if tot > 0.0 { for a in 0..na { row[a] /= tot; } } else { for a in 0..na { row[a] = 1.0 / na as f64; } }
        }
        s
    }

    fn fold_value(&self, n: &Node, p: usize, winner: usize, mode: Mode) -> f64 {
        let pot = n.contrib[0] + n.contrib[1];
        let rk = if n.street > 0 { self.tree.cfg.rake(pot) } else { 0.0 };
        if mode == Mode::Rake { return rk; }
        if p == winner { pot - rk - n.contrib[p] } else { -n.contrib[p] }
    }

    fn pre(&mut self, id: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], boards: &[Board]) -> Vec<f64> {
        let tree = self.tree;
        let n = &tree.nodes[id];
        let cb = combos();
        match n.kind {
            Kind::Fold { winner } => {
                let u = self.fold_value(n, p, winner as usize, mode);
                let (t, c) = sums(opp);
                (0..NC).map(|k| u * disjoint(k, opp, t, &c)).collect()
            }
            Kind::AllinPre => {
                let pot = n.contrib[0] + n.contrib[1];
                let rk = self.tree.cfg.rake(pot);
                let (t, c) = sums(opp);
                if mode == Mode::Rake { return (0..NC).map(|k| rk * disjoint(k, opp, t, &c)).collect(); }
                let mut rc = vec![0f64; NCL];
                let mut rcc = vec![0f64; 52 * NCL];
                for j in 0..NC {
                    let x = opp[j]; if x == 0.0 { continue; }
                    let cl = cb.cls[j] as usize;
                    rc[cl] += x; rcc[cb.a[j] as usize * NCL + cl] += x; rcc[cb.b[j] as usize * NCL + cl] += x;
                }
                (0..NC).map(|k| {
                    let ci = cb.cls[k] as usize; let (a, b) = (cb.a[k] as usize * NCL, cb.b[k] as usize * NCL);
                    let row = &self.eq[ci * NCL..(ci + 1) * NCL];
                    let mut e = opp[k] * row[ci];
                    for cl in 0..NCL { e += row[cl] * (rc[cl] - rcc[a + cl] - rcc[b + cl]); }
                    (pot - rk) * e - n.contrib[p] * disjoint(k, opp, t, &c)
                }).collect()
            }
            Kind::Deal if mode == Mode::BrAbs => self.deal_multi(id, p, own, opp, boards),
            Kind::Deal => self.deal(id, p, mode, own, opp, boards),
            Kind::Showdown => unreachable!("preflop showdown goes through Deal"),
            Kind::Decision => {
                let na = n.children.len();
                let sg = self.strat(n, mode != Mode::Train);
                if n.player as usize == p && mode != Mode::Rake || (mode == Mode::Rake && n.player == 0) {
                    let mut vals = Vec::with_capacity(na);
                    for a in 0..na {
                        let oa: Vec<f64> = (0..NC).map(|k| own[k] * sg[cb.cls[k] as usize * na + a]).collect();
                        vals.push(self.pre(n.children[a], p, mode, &oa, opp, boards));
                    }
                    let mut v = vec![0.0; NC];
                    let mut best = vec![0usize; NCL];
                    if mode == Mode::BrAbs {
                        for cl in 0..NCL {
                            let sc = |a: usize| cb.of_class[cl].iter().map(|&k| vals[a][k as usize]).sum::<f64>();
                            best[cl] = (0..na).max_by(|&x, &y| sc(x).partial_cmp(&sc(y)).unwrap().then(y.cmp(&x))).unwrap();
                        }
                    }
                    for k in 0..NC {
                        let row = cb.cls[k] as usize * na;
                        v[k] = match mode {
                            Mode::Br => (0..na).map(|a| vals[a][k]).fold(f64::MIN, f64::max),
                            Mode::BrAbs => vals[best[cb.cls[k] as usize]][k],
                            _ => (0..na).map(|a| sg[row + a] * vals[a][k]).sum(),
                        };
                    }
                    if mode == Mode::Train {
                        for k in 0..NC {
                            let row = n.info + cb.cls[k] as usize * na;
                            for a in 0..na {
                                self.regret[row + a] += vals[a][k] - v[k];
                                self.ssum[row + a] += own[k] * sg[cb.cls[k] as usize * na + a];
                            }
                        }
                    }
                    if mode == Mode::Eval && n.export.is_some() {
                        let (t, c) = sums(opp);
                        let tv: Vec<f64> = (0..NC).map(|k| disjoint(k, opp, t, &c)).collect();
                        self.captures.insert(id, (vals, tv));
                    }
                    v
                } else {
                    let mut v = vec![0.0; NC];
                    for a in 0..na {
                        let oa: Vec<f64> = (0..NC).map(|k| opp[k] * sg[cb.cls[k] as usize * na + a]).collect();
                        if oa.iter().all(|&x| x == 0.0) { continue; }
                        let w = self.pre(n.children[a], p, mode, own, &oa, boards);
                        for k in 0..NC { v[k] += w[k]; }
                    }
                    v
                }
            }
        }
    }

    fn deal(&mut self, id: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], boards: &[Board]) -> Vec<f64> {
        let n = &self.tree.nodes[id];
        let (child, lo, hi) = (n.children[0], n.lo, n.hi);
        let oppf: Vec<f64> = (0..NC).map(|k| opp[k] * self.fcor[k]).collect();
        let me: &Self = &*self;
        let res: Vec<(Vec<f64>, Vec<f64>, Vec<f64>)> = boards.par_iter().map(|b| me.board(child, p, mode, own, &oppf, b, lo, hi)).collect();
        let mut v = vec![0.0; NC];
        for (bi, (vb, dr, ds)) in res.iter().enumerate() {
            let w = boards[bi].w;
            for k in 0..NC { v[k] += self.kconst * w * vb[k]; }
            if mode == Mode::Train {
                for x in 0..hi - lo {
                    self.regret[lo + x] += self.kconst * w * dr[x];
                    self.ssum[lo + x] += w * ds[x];
                }
            }
        }
        v
    }

    /// the abstract best response below a flop: one action per (node, bucket) over every board at once
    fn deal_multi(&self, id: usize, p: usize, own: &[f64], opp: &[f64], boards: &[Board]) -> Vec<f64> {
        let cb = combos();
        let child = self.tree.nodes[id].children[0];
        let per = |src: &[f64], f: bool| -> Vec<Vec<f64>> {
            boards.iter().map(|b| (0..NC).map(|k| if cb.mask[k] & b.mask == 0 { src[k] * if f { self.fcor[k] } else { 1.0 } } else { 0.0 }).collect()).collect()
        };
        let ones = vec![1.0; NC];
        let (ow, op, sc) = (per(own, false), per(opp, true), per(&ones, true));
        let res = self.post_multi(child, p, &ow, &op, &sc, boards);
        let mut v = vec![0.0; NC];
        for (bi, vb) in res.iter().enumerate() { for k in 0..NC { v[k] += self.kconst * boards[bi].w * vb[k]; } }
        v
    }

    fn post_multi(&self, id: usize, p: usize, own: &[Vec<f64>], opp: &[Vec<f64>], sc: &[Vec<f64>], boards: &[Board]) -> Vec<Vec<f64>> {
        let n = &self.tree.nodes[id];
        if n.kind != Kind::Decision {
            return boards.par_iter().enumerate().map(|(bi, b)| self.post(id, p, Mode::Eval, &own[bi], &opp[bi], &sc[bi], b, &mut [], &mut [], 0)).collect();
        }
        let na = n.children.len();
        let sg = self.strat(n, true);
        let bk: Vec<Vec<usize>> = boards.iter().enumerate().map(|(bi, b)| (0..NC).map(|k| if sc[bi][k] == 0.0 { usize::MAX } else { self.bucket(n.street, b, k) }).collect()).collect();
        if n.player as usize == p {
            let vals: Vec<Vec<Vec<f64>>> = (0..na).map(|a| self.post_multi(n.children[a], p, own, opp, sc, boards)).collect();
            let mut score = vec![0.0; n.nb * na];
            for (bi, b) in boards.iter().enumerate() {
                for k in 0..NC { let x = bk[bi][k]; if x == usize::MAX { continue; } for a in 0..na { score[x * na + a] += b.w * vals[a][bi][k]; } }
            }
            let best: Vec<usize> = (0..n.nb).map(|x| (0..na).max_by(|&i, &j| score[x * na + i].partial_cmp(&score[x * na + j]).unwrap().then(j.cmp(&i))).unwrap()).collect();
            (0..boards.len()).map(|bi| (0..NC).map(|k| { let x = bk[bi][k]; if x == usize::MAX { 0.0 } else { vals[best[x]][bi][k] } }).collect()).collect()
        } else {
            let mut v = vec![vec![0.0; NC]; boards.len()];
            for a in 0..na {
                let oa: Vec<Vec<f64>> = (0..boards.len()).map(|bi| (0..NC).map(|k| { let x = bk[bi][k]; if x == usize::MAX { 0.0 } else { opp[bi][k] * sg[x * na + a] } }).collect()).collect();
                if oa.iter().all(|r| r.iter().all(|&x| x == 0.0)) { continue; }
                let w = self.post_multi(n.children[a], p, own, &oa, sc, boards);
                for bi in 0..boards.len() { for k in 0..NC { v[bi][k] += w[bi][k]; } }
            }
            v
        }
    }

    /// the value vector of a flop leaf for player p (tests): average strategy, the given boards
    pub fn leaf_value(&mut self, id: usize, p: usize, own: &[f64], opp: &[f64], boards: &[Board]) -> Vec<f64> { self.deal(id, p, Mode::Eval, own, opp, boards) }

    fn board(&self, child: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], b: &Board, lo: usize, hi: usize) -> (Vec<f64>, Vec<f64>, Vec<f64>) {
        let cb = combos();
        let ok = |k: usize| cb.mask[k] & b.mask == 0;
        let ownb: Vec<f64> = (0..NC).map(|k| if ok(k) { own[k] } else { 0.0 }).collect();
        let oppb: Vec<f64> = (0..NC).map(|k| if ok(k) { opp[k] } else { 0.0 }).collect();
        let sc: Vec<f64> = (0..NC).map(|k| if ok(k) { self.fcor[k] } else { 0.0 }).collect();
        let (mut dr, mut ds) = if mode == Mode::Train { (vec![0.0; hi - lo], vec![0.0; hi - lo]) } else { (vec![], vec![]) };
        let v = self.post(child, p, mode, &ownb, &oppb, &sc, b, &mut dr, &mut ds, lo);
        (v, dr, ds)
    }

    #[inline]
    fn bucket(&self, street: u8, b: &Board, k: usize) -> usize {
        let d = &self.fd[b.f];
        (match street { 1 => d.flop_b[k], 2 => d.turn_b[b.t * NC + k], _ => d.river_b[b.p * NC + k] }) as usize
    }

    #[allow(clippy::too_many_arguments)]
    fn post(&self, id: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], sc: &[f64], b: &Board, dr: &mut [f64], ds: &mut [f64], lo: usize) -> Vec<f64> {
        let n = &self.tree.nodes[id];
        let cb = combos();
        match n.kind {
            Kind::Fold { winner } => {
                let u = self.fold_value(n, p, winner as usize, mode);
                let (t, c) = sums(opp);
                (0..NC).map(|k| if sc[k] == 0.0 { 0.0 } else { sc[k] * u * disjoint(k, opp, t, &c) }).collect()
            }
            Kind::Showdown => {
                let pot = n.contrib[0] + n.contrib[1];
                let rk = self.tree.cfg.rake(pot);
                let cp = n.contrib[p];
                let (t, c) = sums(opp);
                if mode == Mode::Rake { return (0..NC).map(|k| sc[k] * rk * disjoint(k, opp, t, &c)).collect(); }
                let (win, tie, lose) = (pot - rk - cp, 0.5 * (pot - rk) - cp, -cp);
                let d = &self.fd[b.f];
                let order = &d.sd_order[b.p * NV..(b.p + 1) * NV];
                let rank = &d.sd_rank[b.p * NV..(b.p + 1) * NV];
                let mut v = vec![0.0; NC];
                let (mut cum, mut cc) = (0.0, [0f64; 52]);
                let mut s = 0;
                while s < NV {
                    let mut e = s + 1;
                    while e < NV && rank[e] == rank[s] { e += 1; }
                    let (mut gt, mut gc) = (0.0, [0f64; 52]);
                    for g in s..e { let k = order[g] as usize; let x = opp[k]; gt += x; gc[cb.a[k] as usize] += x; gc[cb.b[k] as usize] += x; }
                    for g in s..e {
                        let k = order[g] as usize;
                        if sc[k] == 0.0 { continue; }
                        let (a, bb) = (cb.a[k] as usize, cb.b[k] as usize);
                        let below = cum - cc[a] - cc[bb];
                        let tied = gt - gc[a] - gc[bb] + opp[k];
                        let tot = t - c[a] - c[bb] + opp[k];
                        v[k] = sc[k] * (below * win + tied * tie + (tot - below - tied) * lose);
                    }
                    cum += gt;
                    for g in s..e { let k = order[g] as usize; let x = opp[k]; cc[cb.a[k] as usize] += x; cc[cb.b[k] as usize] += x; }
                    s = e;
                }
                v
            }
            Kind::Decision => {
                let na = n.children.len();
                let sg = self.strat(n, mode != Mode::Train);
                let bk: Vec<usize> = (0..NC).map(|k| if sc[k] == 0.0 { usize::MAX } else { self.bucket(n.street, b, k) }).collect();
                let mine = if mode == Mode::Rake { n.player == 0 } else { n.player as usize == p };
                if mine {
                    let mut vals = Vec::with_capacity(na);
                    for a in 0..na {
                        let oa: Vec<f64> = (0..NC).map(|k| if bk[k] == usize::MAX { 0.0 } else { own[k] * sg[bk[k] * na + a] }).collect();
                        vals.push(self.post(n.children[a], p, mode, &oa, opp, sc, b, dr, ds, lo));
                    }
                    let mut v = vec![0.0; NC];
                    for k in 0..NC {
                        if bk[k] == usize::MAX { continue; }
                        let row = bk[k] * na;
                        v[k] = if mode == Mode::Br { (0..na).map(|a| vals[a][k]).fold(f64::MIN, f64::max) } else { (0..na).map(|a| sg[row + a] * vals[a][k]).sum() };
                    }
                    if mode == Mode::Train {
                        for k in 0..NC {
                            if bk[k] == usize::MAX { continue; }
                            let row = n.info - lo + bk[k] * na;
                            for a in 0..na {
                                dr[row + a] += vals[a][k] - v[k];
                                ds[row + a] += own[k] * sg[bk[k] * na + a];
                            }
                        }
                    }
                    v
                } else {
                    let mut v = vec![0.0; NC];
                    for a in 0..na {
                        let oa: Vec<f64> = (0..NC).map(|k| if bk[k] == usize::MAX { 0.0 } else { opp[k] * sg[bk[k] * na + a] }).collect();
                        if oa.iter().all(|&x| x == 0.0) { continue; }
                        let w = self.post(n.children[a], p, mode, own, &oa, sc, b, dr, ds, lo);
                        for k in 0..NC { v[k] += w[k]; }
                    }
                    v
                }
            }
            _ => unreachable!(),
        }
    }

    fn root(&mut self, p: usize, mode: Mode, boards: &[Board]) -> f64 {
        let ones = vec![1.0; NC];
        let v = self.pre(0, p, mode, &ones, &ones, boards);
        v.iter().sum::<f64>() / (NC as f64 * 1225.0)
    }

    pub fn has_deal(&self) -> bool { self.tree.nodes.iter().any(|n| n.kind == Kind::Deal) }

    pub fn train_boards(&self, t: usize) -> Vec<Board> {
        if !self.has_deal() { return vec![]; }
        let nb = self.opts.boards.max(1);
        (0..nb).map(|k| {
            let mut rng = Rng::new(self.opts.seed.wrapping_mul(0x2545_F491_4F6C_DD1D) ^ ((t as u64) << 20) ^ k as u64);
            Board::sample(self.fd, &mut rng, 1.0 / nb as f64)
        }).collect()
    }

    /// the evaluation boards: every subset flop with `eval_per_flop` seeded turn-river runouts, weighted by the flop
    pub fn eval_boards(&self) -> Vec<Board> {
        if !self.has_deal() { return vec![]; }
        let m = self.opts.eval_per_flop.max(1);
        let mut out = vec![];
        for (f, d) in self.fd.iter().enumerate() {
            let mut rng = Rng::new(self.opts.seed ^ 0xE7A1_0000 ^ (f as u64) << 8);
            for _ in 0..m {
                let t = rng.below(49); let mut r = rng.below(48); if r >= t { r += 1; }
                out.push(Board::new(self.fd, f, t, r, d.weight / m as f64));
            }
        }
        out
    }

    pub fn iterate(&mut self) {
        self.iter += 1;
        let t = self.iter;
        let boards = self.train_boards(t);
        for p in 0..2 { self.pre(0, p, Mode::Train, &vec![1.0; NC], &vec![1.0; NC], &boards); }
        let tf = t as f64;
        let pos = tf.powf(1.5) / (tf.powf(1.5) + 1.0);
        let g = (tf / (tf + 1.0)).powi(2);
        for x in self.regret.iter_mut() { *x *= if *x > 0.0 { pos } else { 0.5 }; }
        for x in self.ssum.iter_mut() { *x *= g; }
    }

    /// average-strategy values of both players, best-response values, exploitability (bb per hand), expected rake
    pub fn measure(&mut self, boards: &[Board]) -> Measure {
        self.captures.clear();
        let v0 = self.root(0, Mode::Eval, boards);
        let v1 = self.root(1, Mode::Eval, boards);
        let a0 = self.root(0, Mode::BrAbs, boards);
        let a1 = self.root(1, Mode::BrAbs, boards);
        let rake = self.root(0, Mode::Rake, boards);
        let (b0, b1) = if self.opts.full_br { (self.root(0, Mode::Br, boards), self.root(1, Mode::Br, boards)) } else { (f64::NAN, f64::NAN) };
        Measure { v: [v0, v1], br: [a0, a1], expl: 0.5 * ((a0 - v0) + (a1 - v1)), expl_full: 0.5 * ((b0 - v0) + (b1 - v1)), rake }
    }

    pub fn run(&mut self) -> Measure {
        let eval = self.eval_boards();
        for _ in 0..self.opts.iters {
            self.iterate();
            if self.opts.check_every > 0 && self.iter % self.opts.check_every == 0 && self.iter < self.opts.iters {
                let m = self.measure(&eval);
                self.history.push((self.iter, m.expl));
                if self.opts.verbose { eprintln!("  iteration {:>6}: exploitability {:.4} bb/hand ({:.1} mbb/hand)", self.iter, m.expl, 1000.0 * m.expl); }
            }
        }
        let m = self.measure(&eval);
        self.history.push((self.iter, m.expl));
        m
    }

    /// average strategy of an exported node by class: [fold, call, raise] shares, and EVs relative to folding
    pub fn node_table(&self, id: usize) -> (Vec<[f64; 3]>, Vec<[f64; 3]>) {
        let n = &self.tree.nodes[id];
        let na = n.children.len();
        let sg = self.strat(n, true);
        let cb = combos();
        let (vals, tv) = self.captures.get(&id).expect("node captured by measure()");
        let mut strat = vec![[0.0; 3]; NCL];
        let mut ev = vec![[0.0; 3]; NCL];
        for cl in 0..NCL {
            let mut e = [0.0; 3]; let mut have = [false; 3];
            let ks = &cb.of_class[cl];
            let tsum: f64 = ks.iter().map(|&k| tv[k as usize]).sum();
            for a in 0..na {
                let s = n.slots[a] as usize;
                strat[cl][s] += sg[cl * na + a];
                let vs: f64 = ks.iter().map(|&k| vals[a][k as usize]).sum();
                e[s] = if tsum > 0.0 { vs / tsum } else { 0.0 }; have[s] = true;
            }
            if !have[1] { e[1] = e[0]; }
            if !have[2] { e[2] = e[1]; }
            ev[cl] = [0.0, e[1] - e[0], e[2] - e[0]];
        }
        (strat, ev)
    }
}

#[derive(Clone, Copy, Debug)]
/// expl: exploitability in the abstract game (a best response restricted to the same infosets: one action per class
/// preflop and per node and bucket postflop), the convergence metric; expl_full: against a best response that sees its
/// exact cards (abstraction error included; only with Opts::full_br)
pub struct Measure { pub v: [f64; 2], pub br: [f64; 2], pub expl: f64, pub expl_full: f64, pub rake: f64 }
