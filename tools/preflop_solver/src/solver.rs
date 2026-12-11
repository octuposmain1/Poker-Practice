//! Discounted CFR (alternating updates; alpha, beta, gamma in Opts) on range vectors over the 1,326 combos. Preflop is
//! exact and its infosets are the 169 classes. Postflop infosets are (flop, node, bucket): every flop of the weighted
//! subset has its own regrets and average strategy (f32; preflop f64). Every iteration visits every flop of the subset
//! (in parallel, one flop per task) with `runouts` seeded turn-river runouts each, weighted by the flop's weight.
//! Values are in big blinds from the start of the hand (antes and blinds included), so a fold's value is minus what
//! the player has put in, and EV relative to folding is value(action) - value(fold).
//!
//! Card removal against the board: a board must miss both players' cards. The flop subset is not uniform, so each
//! combo i carries a weight f_i = 1 / P(a subset flop misses i), and a pair (i, j) on a board the weight K f_i f_j,
//! with K chosen so a uniform flop distribution gets exactly 1 / P(board misses both hands). The weight is a product,
//! so it is the same seen from either player, and the game stays exactly zero-sum (less the rake).
//!
//! More than two seats (ADR-002: two players to a pot). The opener plays each seat behind it in turn. A seat that is
//! neither the traverser nor its opponent is a "third seat": its action probabilities (uniform range, card removal
//! against each opener combo) scale the opponent's (the opener's) reach. When a defender folds, the opener's next
//! opponent has a fresh uniform range and the fold's probability per opener combo moves into `ext`, a factor on the
//! opener's values. A seat out of a subtree loses its blind and ante. With these the measure of every branch is the same
//! from every seat, so the game is zero-sum over all seats; after a flop the dead blinds are paid on sampled runouts,
//! so there the sum is zero up to that sampling.
use crate::buckets::{Board, FlopData, RefRanges, NV};
use crate::cards::{combos, Rng, NC, NCL};
use crate::tree::{Kind, Node, Tree, MAXA};
use rayon::prelude::*;
use std::cell::RefCell;
use std::collections::HashMap;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode { Train, Eval, Br, BrAbs, BrHold, Rake }

#[derive(Clone, Debug)]
pub struct Opts {
    pub iters: usize,
    /// turn-river runouts per flop per iteration
    pub runouts: usize,
    pub eval_per_flop: usize,
    pub seed: u64,
    pub check_every: usize,
    pub verbose: bool,
    pub full_br: bool,
    /// DCFR: positive regrets x t^a/(t^a+1), negative x t^b/(t^b+1) (0 when `floor`: CFR+), average weights (t/(t+1))^g
    pub alpha: f64,
    pub beta: f64,
    pub gamma: f64,
    /// postflop regrets weighted by own reach within a bucket (default); false: every combo in a bucket counts alike
    pub range_weight: bool,
    pub floor: bool,
}
impl Default for Opts {
    fn default() -> Self { Opts { iters: 2000, runouts: 1, eval_per_flop: 64, seed: 1, check_every: 0, verbose: false, full_br: false, alpha: 1.5, beta: 0.5, gamma: 2.0, floor: false, range_weight: true } }
}

/// what Eval saw at an exported node: each action's value vector, the opponent reach each combo faces, own reach
pub struct Capture { pub vals: Vec<Vec<f64>>, pub tv: Vec<f64>, pub own: Vec<f64> }

pub struct Solver<'a> {
    pub tree: &'a Tree,
    pub fd: &'a [FlopData],
    pub eq: &'a [f64],
    pub rpre: Vec<f64>,
    pub spre: Vec<f64>,
    /// n_flops x n_post
    pub rpost: Vec<f32>,
    pub spost: Vec<f32>,
    pub fcor: Vec<f64>,
    pub kconst: f64,
    pub opts: Opts,
    pub iter: usize,
    pub captures: HashMap<usize, Capture>,
    pub history: Vec<(usize, f64, f64)>,
    /// seconds spent in measure()
    pub measure_s: f64,
    /// each postflop decision node's range-aware bucket table (pot type * 2 + the actor's pair slot)
    pub tbl: Vec<u8>,
}

/// 0: a single-raised or limped pot; 1: a 3-bet pot or bigger (either player put in more than 5bb before the flop)
pub fn pot_type(d: &Node) -> usize { if d.contrib[0].max(d.contrib[1]) > 5.0 { 1 } else { 0 } }

fn choose(n: f64, k: f64) -> f64 { let mut r = 1.0; for i in 0..k as usize { r *= (n - i as f64) / (i as f64 + 1.0); } r }

/// reach sums: total and per card
#[inline]
fn sums(x: &[f64]) -> (f64, [f64; 52]) {
    let cb = combos();
    let (mut t, mut c) = (0.0, [0f64; 52]);
    for k in 0..NC { let v = x[k]; if v != 0.0 { t += v; c[cb.a[k] as usize] += v; c[cb.b[k] as usize] += v; } }
    (t, c)
}
/// the reach of x on combos that share no card with combo k
#[inline]
fn disjoint(k: usize, x: &[f64], t: f64, c: &[f64; 52]) -> f64 {
    let cb = combos();
    t - c[cb.a[k] as usize] - c[cb.b[k] as usize] + x[k]
}
fn disj_all(x: &[f64]) -> Vec<f64> { let (t, c) = sums(x); (0..NC).map(|k| disjoint(k, x, t, &c)).collect() }

/// which runouts of a flop fit a held-out best response: those of every other turn (all of them with one turn only)
fn held_out(boards: &[Board]) -> Vec<bool> {
    let mut turns: Vec<usize> = vec![];
    for b in boards { if !turns.contains(&b.t) { turns.push(b.t); } }
    if turns.len() < 2 { return vec![true; boards.len()]; }
    boards.iter().map(|b| turns.iter().position(|&t| t == b.t).unwrap() % 2 == 0).collect()
}
/// the runouts a held-out best response is scored on, weighted to the flop's full weight
fn held_out_boards(bd: &[Vec<Board>]) -> Vec<Vec<Board>> {
    bd.iter().map(|boards| {
        let fit = held_out(boards);
        let n = fit.iter().filter(|&&x| !x).count();
        if n == 0 { return boards.clone(); }
        let scale = boards.len() as f64 / n as f64;
        boards.iter().zip(&fit).filter(|(_, &f)| !f).map(|(b, _)| Board { w: b.w * scale, ..*b }).collect()
    }).collect()
}

/// reusable range vectors, so the postflop recursion allocates nothing once warm
#[derive(Default)]
struct Arena { free: Vec<Vec<f64>> }
impl Arena {
    fn take(&mut self, n: usize) -> Vec<f64> { let mut v = self.free.pop().unwrap_or_default(); v.clear(); v.resize(n, 0.0); v }
    /// every entry is overwritten by the caller
    fn take_raw(&mut self, n: usize) -> Vec<f64> { let mut v = self.free.pop().unwrap_or_default(); if v.len() != n { v.resize(n, 0.0); } v }
    fn give(&mut self, v: Vec<f64>) { self.free.push(v); }
}
thread_local! { static ARENA: RefCell<Arena> = RefCell::new(Arena::default()); }

#[inline]
fn row_strat(reg: &[f32], ss: &[f32], base: usize, na: usize, avg: bool, out: &mut [f64]) {
    let mut tot = 0.0;
    if avg { for a in 0..na { out[a] = ss[base + a] as f64; tot += out[a]; } }
    if !(tot > 1e-12) { tot = 0.0; for a in 0..na { out[a] = (reg[base + a] as f64).max(0.0); tot += out[a]; } }
    if tot > 0.0 { for a in 0..na { out[a] /= tot; } } else { for a in 0..na { out[a] = 1.0 / na as f64; } }
}

impl<'a> Solver<'a> {
    pub fn new(tree: &'a Tree, fd: &'a [FlopData], eq: &'a [f64], opts: Opts) -> Solver<'a> {
        let cb = combos();
        let mut fcor = vec![1.0; NC];
        if !fd.is_empty() {
            for k in 0..NC {
                let p: f64 = fd.iter().filter(|d| d.mask & cb.mask[k] == 0).map(|d| d.weight).sum();
                fcor[k] = if p > 1e-9 { 1.0 / p } else { 0.0 };
            }
        }
        let q1 = choose(50.0, 3.0) / choose(52.0, 3.0);
        let q2 = choose(48.0, 3.0) / choose(52.0, 3.0);
        let r = choose(45.0, 2.0) / choose(49.0, 2.0);
        let kconst = q1 * q1 / (q2 * r);
        let np = if fd.is_empty() { 0 } else { tree.n_post * fd.len() };
        let mut tbl = vec![0u8; tree.nodes.len()];
        for d in tree.nodes.iter().filter(|n| n.kind == Kind::Deal) {
            let pt = pot_type(d);
            for (i, n) in tree.nodes.iter().enumerate() {
                if n.street > 0 && n.kind == Kind::Decision && n.info >= d.lo && n.info < d.hi {
                    let slot = if n.sub.pair[0] == n.player { 0 } else { 1 };
                    tbl[i] = (pt * 2 + slot) as u8;
                }
            }
        }
        Solver { tree, fd, eq, rpre: vec![0.0; tree.n_pre], spre: vec![0.0; tree.n_pre], rpost: vec![0.0; np], spost: vec![0.0; np], fcor, kconst, opts, iter: 0,
            captures: HashMap::new(), history: vec![], measure_s: 0.0, tbl }
    }

    /// preflop strategy rows (169 x actions): current (regret matching) or average
    pub fn strat(&self, n: &Node, avg: bool) -> Vec<f64> {
        let na = n.children.len();
        let mut s = vec![0.0; n.nb * na];
        for b in 0..n.nb {
            let base = n.info + b * na;
            let row = &mut s[b * na..(b + 1) * na];
            let mut tot = 0.0;
            if avg { for a in 0..na { row[a] = self.spre[base + a]; tot += row[a]; } }
            if !(tot > 1e-12) { tot = 0.0; for a in 0..na { row[a] = self.rpre[base + a].max(0.0); tot += row[a]; } }
            if tot > 0.0 { for a in 0..na { row[a] /= tot; } } else { for a in 0..na { row[a] = 1.0 / na as f64; } }
        }
        s
    }

    fn fold_value(&self, n: &Node, p: usize, winner: usize, mode: Mode) -> f64 {
        let pot = n.pot();
        let rk = if n.street > 0 { self.tree.cfg.rake(pot) } else { 0.0 };
        if mode == Mode::Rake { return rk; }
        let mine = n.contrib[n.slot(p as u8)] + self.tree.cfg.sunk(p);
        if p == winner { pot - rk - mine } else { -mine }
    }

    fn pre(&mut self, id: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], ext: &[f64], bd: &[Vec<Board>]) -> Vec<f64> {
        let mut v = self.pre_raw(id, p, mode, own, opp, ext, bd);
        let n = &self.tree.nodes[id];
        if n.kind != Kind::Decision && n.kind != Kind::Deal { for k in 0..NC { v[k] *= ext[k]; } }
        v
    }

    fn pre_raw(&mut self, id: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], ext: &[f64], bd: &[Vec<Board>]) -> Vec<f64> {
        let tree = self.tree;
        let n = &tree.nodes[id];
        let cfg = &tree.cfg;
        let cb = combos();
        if (n.seats >> p) & 1 == 0 {
            // p is out of this subtree: it loses its blind and ante (ext is applied by pre())
            let c = if mode == Mode::Rake { 0.0 } else { -(cfg.blind(p) + cfg.ante + cfg.sunk(p)) };
            return disj_all(opp).into_iter().map(|x| c * x).collect();
        }
        match n.kind {
            Kind::Walk => {
                let u = if mode == Mode::Rake { 0.0 } else { n.pay[p] };
                disj_all(opp).into_iter().map(|x| u * x).collect()
            }
            Kind::Fold { winner } => {
                let u = self.fold_value(n, p, winner as usize, mode);
                disj_all(opp).into_iter().map(|x| u * x).collect()
            }
            Kind::AllinPre => {
                let pot = n.pot();
                let rk = cfg.rake(pot);
                let (t, c) = sums(opp);
                if mode == Mode::Rake { return (0..NC).map(|k| rk * disjoint(k, opp, t, &c)).collect(); }
                let mine = n.contrib[n.slot(p as u8)] + cfg.sunk(p);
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
                    (pot - rk) * e - mine * disjoint(k, opp, t, &c)
                }).collect()
            }
            Kind::Deal if matches!(mode, Mode::BrAbs | Mode::Br | Mode::BrHold) => self.deal_abs(id, p, mode, own, opp, ext, bd),
            Kind::Deal => self.deal(id, p, mode, own, opp, ext, bd),
            Kind::Showdown => unreachable!("preflop showdown goes through Deal"),
            Kind::Decision => {
                let na = n.children.len();
                let sg = self.strat(n, mode != Mode::Train);
                let s = n.player as usize;
                let o = cfg.opener;
                if s == p {
                    let mut vals = Vec::with_capacity(na);
                    for a in 0..na {
                        let oa: Vec<f64> = (0..NC).map(|k| own[k] * sg[cb.cls[k] as usize * na + a]).collect();
                        vals.push(self.pre(n.children[a], p, mode, &oa, opp, ext, bd));
                    }
                    let mut v = vec![0.0; NC];
                    let mut best = vec![0usize; NCL];
                    if mode == Mode::BrAbs || mode == Mode::BrHold {
                        for cl in 0..NCL {
                            let sc = |a: usize| cb.of_class[cl].iter().map(|&k| vals[a][k as usize]).sum::<f64>();
                            best[cl] = (0..na).max_by(|&x, &y| sc(x).partial_cmp(&sc(y)).unwrap().then(y.cmp(&x))).unwrap();
                        }
                    }
                    for k in 0..NC {
                        let row = cb.cls[k] as usize * na;
                        v[k] = match mode {
                            Mode::Br => (0..na).map(|a| vals[a][k]).fold(f64::MIN, f64::max),
                            Mode::BrAbs | Mode::BrHold => vals[best[cb.cls[k] as usize]][k],
                            _ => (0..na).map(|a| sg[row + a] * vals[a][k]).sum(),
                        };
                    }
                    if mode == Mode::Train {
                        for k in 0..NC {
                            let row = n.info + cb.cls[k] as usize * na;
                            for a in 0..na {
                                self.rpre[row + a] += vals[a][k] - v[k];
                                self.spre[row + a] += own[k] * sg[cb.cls[k] as usize * na + a];
                            }
                        }
                    }
                    if mode == Mode::Eval && n.export.is_some() {
                        self.captures.insert(id, Capture { vals, tv: disj_all(opp).into_iter().zip(ext).map(|(x, e)| x * e).collect(), own: own.to_vec() });
                    }
                    v
                } else if p >= o && (p == o || s == o) {
                    // the traverser's opponent acts. After a defender's fold the next defender is a fresh opponent (uniform
                    // range); the fold's probability, card removal against each of the opener's combos included, moves
                    // into ext
                    let mut v = vec![0.0; NC];
                    for a in 0..na {
                        let oa: Vec<f64> = (0..NC).map(|k| opp[k] * sg[cb.cls[k] as usize * na + a]).collect();
                        if oa.iter().all(|&x| x == 0.0) { continue; }
                        let w = if n.switch[a] {
                            let (t, c) = sums(&oa);
                            let e2: Vec<f64> = (0..NC).map(|k| ext[k] * disjoint(k, &oa, t, &c) / 1225.0).collect();
                            self.pre(n.children[a], p, mode, own, &vec![1.0; NC], &e2, bd)
                        } else { self.pre(n.children[a], p, mode, own, &oa, ext, bd) };
                        for k in 0..NC { v[k] += w[k]; }
                    }
                    v
                } else {
                    // a third seat: each action's probability from its uniform range, card removal against the opener's
                    // combos (the opponent's reach) included
                    let mut v = vec![0.0; NC];
                    for a in 0..na {
                        let sa: Vec<f64> = (0..NC).map(|k| sg[cb.cls[k] as usize * na + a]).collect();
                        let (t, c) = sums(&sa);
                        let oa: Vec<f64> = (0..NC).map(|k| opp[k] * disjoint(k, &sa, t, &c) / 1225.0).collect();
                        if oa.iter().all(|&x| x == 0.0) { continue; }
                        let w = self.pre(n.children[a], p, mode, own, &oa, ext, bd);
                        for k in 0..NC { v[k] += w[k]; }
                    }
                    v
                }
            }
        }
    }

    fn deal(&mut self, id: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], ext: &[f64], bd: &[Vec<Board>]) -> Vec<f64> {
        let child = self.tree.nodes[id].children[0];
        let oppf: Vec<f64> = (0..NC).map(|k| opp[k] * self.fcor[k]).collect();
        let np = self.tree.n_post;
        let mut rp = std::mem::take(&mut self.rpost);
        let mut sp = std::mem::take(&mut self.spost);
        let me: &Self = &*self;
        let res: Vec<Vec<f64>> = rp.par_chunks_mut(np).zip(sp.par_chunks_mut(np)).zip(bd.par_iter()).map(|((rg, ss), boards)| {
            ARENA.with(|cell| {
                let ar = &mut *cell.borrow_mut();
                let mut v = vec![0.0; NC];
                for b in boards {
                    let vb = me.board(child, p, mode, own, &oppf, ext, b, rg, ss, ar);
                    for k in 0..NC { v[k] += me.kconst * b.w * vb[k]; }
                    ar.give(vb);
                }
                v
            })
        }).collect();
        self.rpost = rp;
        self.spost = sp;
        let mut v = vec![0.0; NC];
        for r in &res { for k in 0..NC { v[k] += r[k]; } }
        v
    }

    /// a best response below a flop, over each flop's runouts at once. Abstract: one action per (flop, node, bucket).
    /// Full (`full`): one action per combo and the cards dealt so far (flop; flop and turn; the whole board), so it
    /// never sees a card before it falls.
    #[allow(clippy::too_many_arguments)]
    fn deal_abs(&self, id: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], ext: &[f64], bd: &[Vec<Board>]) -> Vec<f64> {
        let cb = combos();
        let child = self.tree.nodes[id].children[0];
        let np = self.tree.n_post;
        let res: Vec<Vec<f64>> = bd.par_iter().enumerate().map(|(f, boards)| {
            let per = |src: &[f64], fc: bool| -> Vec<Vec<f64>> {
                boards.iter().map(|b| (0..NC).map(|k| if cb.mask[k] & b.mask == 0 { src[k] * if fc { self.fcor[k] } else { 1.0 } } else { 0.0 }).collect()).collect()
            };
            let (ow, op, sc) = (per(own, false), per(opp, true), per(ext, true));
            let (rg, ss) = (&self.rpost[f * np..(f + 1) * np], &self.spost[f * np..(f + 1) * np]);
            let full = mode == Mode::Br;
            // held out: the best response is fitted on half the turns and scored on the other half
            let fit = if mode == Mode::BrHold { held_out(boards) } else { vec![true; boards.len()] };
            let scale = if mode == Mode::BrHold { boards.len() as f64 / fit.iter().filter(|&&x| !x).count() as f64 } else { 1.0 };
            let r = self.post_multi(child, p, full, &fit, &ow, &op, &sc, boards, rg, ss);
            let mut v = vec![0.0; NC];
            for (bi, vb) in r.iter().enumerate() {
                if mode == Mode::BrHold && fit[bi] { continue; }
                for k in 0..NC { v[k] += self.kconst * boards[bi].w * scale * vb[k]; }
            }
            v
        }).collect();
        let mut v = vec![0.0; NC];
        for r in &res { for k in 0..NC { v[k] += r[k]; } }
        v
    }

    #[allow(clippy::too_many_arguments)]
    fn post_multi(&self, id: usize, p: usize, full: bool, fit: &[bool], own: &[Vec<f64>], opp: &[Vec<f64>], sc: &[Vec<f64>], boards: &[Board], rg: &[f32], ss: &[f32]) -> Vec<Vec<f64>> {
        let n = &self.tree.nodes[id];
        if n.kind != Kind::Decision {
            return boards.par_iter().enumerate().map(|(bi, b)| { let mut ar = Arena::default(); self.term(n, p, Mode::Eval, &opp[bi], &sc[bi], b, &mut ar) }).collect();
        }
        let na = n.children.len();
        let mut sg = vec![0.0; n.nb * na];
        for x in 0..n.nb { row_strat(rg, ss, n.info + x * na, na, true, &mut sg[x * na..(x + 1) * na]); }
        let bk: Vec<Vec<usize>> = boards.iter().enumerate().map(|(bi, b)| (0..NC).map(|k| if sc[bi][k] == 0.0 { usize::MAX } else { self.bucket(id, n.street, b, k) }).collect()).collect();
        if n.player as usize == p {
            let vals: Vec<Vec<Vec<f64>>> = (0..na).map(|a| self.post_multi(n.children[a], p, full, fit, own, opp, sc, boards, rg, ss)).collect();
            // the group each (board, combo) decides in
            let (ng, key): (usize, Vec<Vec<usize>>) = if full {
                let mut turns: Vec<usize> = boards.iter().map(|b| b.t).collect(); turns.sort_unstable(); turns.dedup();
                let g = |bi: usize| match n.street { 1 => 0, 2 => turns.binary_search(&boards[bi].t).unwrap(), _ => bi };
                let ng = match n.street { 1 => 1, 2 => turns.len(), _ => boards.len() } * NC;
                (ng, (0..boards.len()).map(|bi| (0..NC).map(|k| if bk[bi][k] == usize::MAX { usize::MAX } else { g(bi) * NC + k }).collect()).collect())
            } else { (n.nb, bk.clone()) };
            let mut score = vec![0.0; ng * na];
            for (bi, b) in boards.iter().enumerate() {
                if !fit[bi] { continue; }
                // weighted by own reach: an abstract action serves the combos this seat actually brings here
                for k in 0..NC { let x = key[bi][k]; if x == usize::MAX { continue; } let w = b.w * if self.opts.range_weight { own[bi][k] } else { 1.0 }; for a in 0..na { score[x * na + a] += w * vals[a][bi][k]; } }
            }
            let bk = key;
            let best: Vec<usize> = (0..ng).map(|x| (0..na).max_by(|&i, &j| score[x * na + i].partial_cmp(&score[x * na + j]).unwrap().then(j.cmp(&i))).unwrap()).collect();
            (0..boards.len()).map(|bi| (0..NC).map(|k| { let x = bk[bi][k]; if x == usize::MAX { 0.0 } else { vals[best[x]][bi][k] } }).collect()).collect()
        } else {
            let mut v = vec![vec![0.0; NC]; boards.len()];
            for a in 0..na {
                let oa: Vec<Vec<f64>> = (0..boards.len()).map(|bi| (0..NC).map(|k| { let x = bk[bi][k]; if x == usize::MAX { 0.0 } else { opp[bi][k] * sg[x * na + a] } }).collect()).collect();
                if oa.iter().all(|r| r.iter().all(|&x| x == 0.0)) { continue; }
                let w = self.post_multi(n.children[a], p, full, fit, own, &oa, sc, boards, rg, ss);
                for bi in 0..boards.len() { for k in 0..NC { v[bi][k] += w[bi][k]; } }
            }
            v
        }
    }

    /// the value vector of a flop leaf for seat p (tests): average strategy, the given runouts per flop
    pub fn leaf_value(&mut self, id: usize, p: usize, own: &[f64], opp: &[f64], bd: &[Vec<Board>]) -> Vec<f64> { self.deal(id, p, Mode::Eval, own, opp, &vec![1.0; NC], bd) }

    #[allow(clippy::too_many_arguments)]
    fn board(&self, child: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], ext: &[f64], b: &Board, rg: &mut [f32], ss: &mut [f32], ar: &mut Arena) -> Vec<f64> {
        let cb = combos();
        let (mut ownb, mut oppb, mut sc) = (ar.take(NC), ar.take(NC), ar.take(NC));
        for k in 0..NC { if cb.mask[k] & b.mask == 0 { ownb[k] = own[k]; oppb[k] = opp[k]; sc[k] = self.fcor[k] * ext[k]; } }
        let v = self.post(child, p, mode, &ownb, &oppb, &sc, b, rg, ss, ar);
        ar.give(ownb); ar.give(oppb); ar.give(sc);
        v
    }

    #[inline]
    fn bucket(&self, id: usize, street: u8, b: &Board, k: usize) -> usize {
        let d = &self.fd[b.f];
        if !d.rturn.is_empty() {
            let t = self.tbl[id] as usize;
            return (match street { 1 => d.rflop[t][k], 2 => d.rturn[t][b.t * NC + k], _ => d.rriver[t][b.p * NC + k] }) as usize;
        }
        (match street { 1 => d.flop_b[k], 2 => d.turn_b[b.t * NC + k], _ => d.river_b[b.p * NC + k] }) as usize
    }

    /// reference ranges for range-aware buckets, from the average preflop strategy: each flop leaf's two players'
    /// reach (by combo), normalized, mixed over the leaves of a pot type by how often the leaf is reached (every
    /// seat's mean reach, the seats that folded included)
    pub fn ref_ranges(&self) -> RefRanges {
        let cb = combos();
        let n = self.tree.cfg.n;
        let mut acc = [[vec![0.0; NC], vec![0.0; NC]], [vec![0.0; NC], vec![0.0; NC]]];
        let mut stack: Vec<(usize, Vec<Vec<f64>>)> = vec![(0, vec![vec![1.0; NCL]; n])];
        while let Some((id, reach)) = stack.pop() {
            let nd = &self.tree.nodes[id];
            match nd.kind {
                Kind::Decision if nd.street == 0 => {
                    let na = nd.children.len();
                    let sg = self.strat(nd, true);
                    let p = nd.player as usize;
                    for a in 0..na {
                        let mut r = reach.clone();
                        for c in 0..NCL { r[p][c] *= sg[c * na + a]; }
                        stack.push((nd.children[a], r));
                    }
                }
                Kind::Deal => {
                    let mean = |r: &[f64]| (0..NCL).map(|c| r[c] * cb.of_class[c].len() as f64).sum::<f64>() / NC as f64;
                    let mass: f64 = reach.iter().map(|r| mean(r)).product();
                    if !(mass > 0.0) { continue; }
                    let pt = pot_type(nd);
                    for slot in 0..2 {
                        let r = &reach[nd.sub.pair[slot] as usize];
                        let tot = mean(r) * NC as f64;
                        for k in 0..NC { acc[pt][slot][k] += mass * r[cb.cls[k] as usize] / tot; }
                    }
                }
                _ => {}
            }
        }
        for pt in 0..2 { for slot in 0..2 {
            let s: f64 = acc[pt][slot].iter().sum();
            for x in acc[pt][slot].iter_mut() { *x = if s > 0.0 { *x / s * NC as f64 } else { 1.0 }; }
        } }
        RefRanges { w: acc }
    }

    /// a postflop terminal: fold or showdown
    fn term(&self, n: &Node, p: usize, mode: Mode, opp: &[f64], sc: &[f64], b: &Board, ar: &mut Arena) -> Vec<f64> {
        let cb = combos();
        let mut v = ar.take(NC);
        let (t, c) = sums(opp);
        match n.kind {
            Kind::Fold { winner } => {
                let u = self.fold_value(n, p, winner as usize, mode);
                for k in 0..NC { if sc[k] != 0.0 { v[k] = sc[k] * u * disjoint(k, opp, t, &c); } }
            }
            Kind::Showdown => {
                let pot = n.pot();
                let rk = self.tree.cfg.rake(pot);
                if mode == Mode::Rake { for k in 0..NC { v[k] = sc[k] * rk * disjoint(k, opp, t, &c); } return v; }
                let cp = n.contrib[n.slot(p as u8)] + self.tree.cfg.sunk(p);
                let (win, tie, lose) = (pot - rk - cp, 0.5 * (pot - rk) - cp, -cp);
                let d = &self.fd[b.f];
                let order = &d.sd_order[b.p * NV..(b.p + 1) * NV];
                let rank = &d.sd_rank[b.p * NV..(b.p + 1) * NV];
                let (mut cum, mut cc, mut gc) = (0.0, [0f64; 52], [0f64; 52]);
                let mut s = 0;
                while s < NV {
                    let mut e = s + 1;
                    while e < NV && rank[e] == rank[s] { e += 1; }
                    let mut gt = 0.0;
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
                    for g in s..e { let k = order[g] as usize; let x = opp[k]; cc[cb.a[k] as usize] += x; cc[cb.b[k] as usize] += x; gc[cb.a[k] as usize] = 0.0; gc[cb.b[k] as usize] = 0.0; }
                    s = e;
                }
            }
            _ => unreachable!(),
        }
        v
    }

    #[allow(clippy::too_many_arguments)]
    fn post(&self, id: usize, p: usize, mode: Mode, own: &[f64], opp: &[f64], sc: &[f64], b: &Board, rg: &mut [f32], ss: &mut [f32], ar: &mut Arena) -> Vec<f64> {
        let n = &self.tree.nodes[id];
        if n.kind != Kind::Decision { return self.term(n, p, mode, opp, sc, b, ar); }
        let na = n.children.len();
        let mut sg = ar.take_raw(n.nb * na);
        for x in 0..n.nb { row_strat(rg, ss, n.info + x * na, na, mode != Mode::Train, &mut sg[x * na..(x + 1) * na]); }
        const NO: u16 = u16::MAX;
        let mut bk = [NO; NC];
        for k in 0..NC { if sc[k] != 0.0 { bk[k] = (self.bucket(id, n.street, b, k) * na) as u16; } }
        let mut v;
        if n.player as usize == p {
            let mut vals: [Vec<f64>; MAXA] = Default::default();
            for a in 0..na {
                let mut oa = ar.take_raw(NC);
                for k in 0..NC { oa[k] = if bk[k] == NO { 0.0 } else { own[k] * sg[bk[k] as usize + a] }; }
                vals[a] = self.post(n.children[a], p, mode, &oa, opp, sc, b, rg, ss, ar);
                ar.give(oa);
            }
            v = ar.take_raw(NC);
            let mut acc = if mode == Mode::Train { ar.take(2 * n.nb * na) } else { Vec::new() };
            let m = n.nb * na;
            // range weights: a bucket holds combos this seat reaches with different probability (it forgets its
            // preflop hand and earlier buckets), so each combo's regret counts in proportion to its own reach, scaled
            // so the bucket's weights still sum to its combo count (all equal reach: weight 1, plain CFR)
            let mut rw = if mode == Mode::Train { ar.take(2 * n.nb) } else { Vec::new() };
            if mode == Mode::Train && self.opts.range_weight {
                for k in 0..NC { if bk[k] != NO { let x = bk[k] as usize / na; rw[x] += own[k]; rw[n.nb + x] += 1.0; } }
                for x in 0..n.nb { rw[x] = if rw[x] > 0.0 { rw[n.nb + x] / rw[x] } else { -1.0 }; }
            }
            for k in 0..NC {
                if bk[k] == NO { v[k] = 0.0; continue; }
                let row = bk[k] as usize;
                v[k] = if mode == Mode::Br { (0..na).map(|a| vals[a][k]).fold(f64::MIN, f64::max) } else { (0..na).map(|a| sg[row + a] * vals[a][k]).sum() };
                if mode == Mode::Train {
                    let x = row / na;
                    let w = if !self.opts.range_weight || rw[x] < 0.0 { 1.0 } else { own[k] * rw[x] };
                    for a in 0..na { acc[row + a] += w * (vals[a][k] - v[k]); acc[m + row + a] += own[k] * sg[row + a]; }
                }
            }
            if mode == Mode::Train { ar.give(rw); }
            if mode == Mode::Train {
                for i in 0..m { rg[n.info + i] += acc[i] as f32; ss[n.info + i] += acc[m + i] as f32; }
                ar.give(acc);
            }
            for a in 0..na { ar.give(std::mem::take(&mut vals[a])); }
        } else {
            v = ar.take(NC);
            for a in 0..na {
                let mut oa = ar.take_raw(NC);
                let mut any = false;
                for k in 0..NC { oa[k] = if bk[k] == NO { 0.0 } else { opp[k] * sg[bk[k] as usize + a] }; any |= oa[k] != 0.0; }
                if any {
                    let w = self.post(n.children[a], p, mode, own, &oa, sc, b, rg, ss, ar);
                    for k in 0..NC { v[k] += w[k]; }
                    ar.give(w);
                }
                ar.give(oa);
            }
        }
        ar.give(sg);
        v
    }

    fn root(&mut self, p: usize, mode: Mode, bd: &[Vec<Board>]) -> f64 {
        let ones = vec![1.0; NC];
        let v = self.pre(0, p, mode, &ones, &ones, &ones, bd);
        v.iter().sum::<f64>() / (NC as f64 * 1225.0)
    }

    pub fn has_deal(&self) -> bool { self.tree.nodes.iter().any(|n| n.kind == Kind::Deal) }

    /// this iteration's runouts: `runouts` per flop of the subset, seeded by (seed, iteration, flop, runout)
    pub fn train_boards(&self, t: usize) -> Vec<Vec<Board>> {
        if !self.has_deal() { return vec![]; }
        let m = self.opts.runouts.max(1);
        self.fd.iter().enumerate().map(|(f, d)| (0..m).map(|k| {
            let mut rng = Rng::new(self.opts.seed.wrapping_mul(0x2545_F491_4F6C_DD1D) ^ ((t as u64) << 24) ^ ((f as u64) << 8) ^ k as u64);
            let tt = rng.below(49); let mut r = rng.below(48); if r >= tt { r += 1; }
            Board::new(self.fd, f, tt, r, d.weight / m as f64)
        }).collect()).collect()
    }

    /// the evaluation runouts: about `eval_per_flop` per flop of the subset, as T seeded turns with R rivers each (T and R
    /// near its square root), so a turn decision is measured over several rivers
    pub fn eval_boards(&self) -> Vec<Vec<Board>> {
        if !self.has_deal() { return vec![]; }
        let m = self.opts.eval_per_flop.max(1);
        let nt = ((m as f64).sqrt().ceil() as usize).min(49);
        let nr = m.div_ceil(nt).min(48);
        self.fd.iter().enumerate().map(|(f, d)| {
            let mut rng = Rng::new(self.opts.seed ^ 0xE7A1_0000 ^ (f as u64) << 8);
            let pick = |rng: &mut Rng, n: usize, from: &mut Vec<usize>| -> Vec<usize> { (0..n).map(|_| { let i = rng.below(from.len()); from.swap_remove(i) }).collect() };
            let turns = pick(&mut rng, nt, &mut (0..49).collect());
            let mut out = vec![];
            for t in turns {
                for r in pick(&mut rng, nr, &mut (0..49).filter(|&x| x != t).collect()) { out.push(Board::new(self.fd, f, t, r, d.weight / (nt * nr) as f64)); }
            }
            out
        }).collect()
    }

    pub fn iterate(&mut self) {
        self.iter += 1;
        let t = self.iter;
        let bd = self.train_boards(t);
        let ones = vec![1.0; NC];
        for p in self.tree.seats_in_play() { self.pre(0, p as usize, Mode::Train, &ones, &ones, &ones, &bd); }
        let tf = t as f64;
        let o = &self.opts;
        let pos = tf.powf(o.alpha) / (tf.powf(o.alpha) + 1.0);
        let neg = if o.floor { 0.0 } else { tf.powf(o.beta) / (tf.powf(o.beta) + 1.0) };
        let g = (tf / (tf + 1.0)).powf(o.gamma);
        for x in self.rpre.iter_mut() { *x *= if *x > 0.0 { pos } else { neg }; }
        for x in self.spre.iter_mut() { *x *= g; }
        let (pf, nf, gf) = (pos as f32, neg as f32, g as f32);
        self.rpost.par_chunks_mut(1 << 16).for_each(|c| for x in c.iter_mut() { *x *= if *x > 0.0 { pf } else { nf }; });
        self.spost.par_chunks_mut(1 << 16).for_each(|c| for x in c.iter_mut() { *x *= gf; });
    }

    /// average-strategy values of every seat, abstract best-response values of the seats that act, exploitability
    /// (their mean best-response gain, bb per hand), expected rake
    pub fn measure(&mut self, bd: &[Vec<Board>]) -> Measure {
        let t0 = std::time::Instant::now();
        let m = self.measure_inner(bd);
        self.measure_s += t0.elapsed().as_secs_f64();
        m
    }
    fn measure_inner(&mut self, bd: &[Vec<Board>]) -> Measure {
        self.captures.clear();
        let n = self.tree.cfg.n;
        let seats: Vec<usize> = self.tree.seats_in_play().into_iter().map(|s| s as usize).collect();
        let v: Vec<f64> = (0..n).map(|p| self.root(p, Mode::Eval, bd)).collect();
        let mut br = v.clone();
        for &p in &seats { br[p] = self.root(p, Mode::BrAbs, bd); }
        let expl = seats.iter().map(|&p| br[p] - v[p]).sum::<f64>() / seats.len() as f64;
        let hb = held_out_boards(bd);
        let expl_held = seats.iter().map(|&p| self.root(p, Mode::BrHold, bd) - self.root(p, Mode::Eval, &hb)).sum::<f64>() / seats.len() as f64;
        let mut br_full = vec![f64::NAN; n];
        if self.opts.full_br { for &p in &seats { br_full[p] = self.root(p, Mode::Br, bd); } }
        let expl_full = if self.opts.full_br { seats.iter().map(|&p| br_full[p] - v[p]).sum::<f64>() / seats.len() as f64 } else { f64::NAN };
        let o = self.tree.cfg.opener;
        let rake = self.root(o, Mode::Rake, bd);
        Measure { v, br, br_full, expl, expl_held, expl_full, rake }
    }

    pub fn run(&mut self) -> Measure {
        let eval = self.eval_boards();
        for _ in 0..self.opts.iters {
            self.iterate();
            if self.opts.check_every > 0 && self.iter % self.opts.check_every == 0 && self.iter < self.opts.iters {
                let m = self.measure(&eval);
                self.history.push((self.iter, m.expl, m.expl_held));
                if self.opts.verbose { eprintln!("  iteration {:>6}: exploitability {:.1} mbb/hand (held out {:.1})", self.iter, 1000.0 * m.expl, 1000.0 * m.expl_held); }
            }
        }
        let m = self.measure(&eval);
        self.history.push((self.iter, m.expl, m.expl_held));
        m
    }

    /// average strategy of an exported node by class: [fold, call, raise] shares, and EVs relative to folding
    pub fn node_table(&self, id: usize) -> (Vec<[f64; 3]>, Vec<[f64; 3]>) {
        let n = &self.tree.nodes[id];
        let na = n.children.len();
        let sg = self.strat(n, true);
        let cb = combos();
        let cap = self.captures.get(&id).expect("node captured by measure()");
        let mut strat = vec![[0.0; 3]; NCL];
        let mut ev = vec![[0.0; 3]; NCL];
        for cl in 0..NCL {
            let mut e = [0.0; 3]; let mut have = [false; 3];
            let ks = &cb.of_class[cl];
            let tsum: f64 = ks.iter().map(|&k| cap.tv[k as usize]).sum();
            for a in 0..na {
                let s = n.slots[a] as usize;
                strat[cl][s] += sg[cl * na + a];
                let vs: f64 = ks.iter().map(|&k| cap.vals[a][k as usize]).sum();
                e[s] = if tsum > 0.0 { vs / tsum } else { 0.0 }; have[s] = true;
            }
            if !have[1] { e[1] = e[0]; }
            if !have[2] { e[2] = e[1]; }
            ev[cl] = [0.0, e[1] - e[0], e[2] - e[0]];
        }
        (strat, ev)
    }

    /// fold / call / raise shares of an exported node, weighted by how often each combo reaches it (own reach times the
    /// opponent reach it faces)
    pub fn reach_shares(&self, id: usize) -> [f64; 3] {
        let n = &self.tree.nodes[id];
        let na = n.children.len();
        let sg = self.strat(n, true);
        let cb = combos();
        let cap = self.captures.get(&id).expect("node captured by measure()");
        let (mut sh, mut w) = ([0.0; 3], 0.0);
        for k in 0..NC {
            let r = cap.own[k] * cap.tv[k];
            if r == 0.0 { continue; }
            w += r;
            for a in 0..na { sh[n.slots[a] as usize] += r * sg[cb.cls[k] as usize * na + a]; }
        }
        if w > 0.0 { for x in sh.iter_mut() { *x /= w; } }
        sh
    }
}

#[derive(Clone, Debug)]
/// v, br: per seat. expl: exploitability in the abstract game (a best response restricted to the same infosets: one
/// action per class preflop and per flop, node and bucket postflop), the convergence metric; expl_full: against a best
/// response that sees its exact cards (abstraction error included; only with Opts::full_br); expl_held: the abstract
/// best response fitted on half the measuring runouts and scored on the other half, which removes the gain it gets from
/// fitting their noise (it can be slightly negative)
pub struct Measure { pub v: Vec<f64>, pub br: Vec<f64>, pub br_full: Vec<f64>, pub expl: f64, pub expl_held: f64, pub expl_full: f64, pub rake: f64 }
