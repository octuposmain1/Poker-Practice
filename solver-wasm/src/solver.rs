//! Discounted CFR over the flat arena, with the same schedule, update order and exploitability as
//! public/js/river_cfr.js (α 1.5, β 0, γ 3, strategy sums restarted on powers of 4, alternating updates: OOP's pass
//! first, IP's pass against OOP's updated strategy).
//!
//! Each pass over a region runs in three sweeps instead of one recursion:
//! 1. top down: every decision node's strategy, and the reach vectors it hands to its children;
//! 2. terminals: the opponent mass every terminal needs, four reach vectors at a time in the SIMD lanes (siblings
//!    that share an opponent reach share the work), then each terminal's values as a linear combination;
//! 3. bottom up: node values, and the regret and strategy-sum updates.
//!
//! A terminal's values depend only on the opponent's reach, which the top-down sweep fixes, so this does exactly what
//! the recursive pass does. On a turn game the river subtrees (one per chance node and representative card) run
//! between the root region's sweeps, in parallel with the `threads` feature, and every chance node is reduced
//! sequentially in card order, so results do not depend on the thread count.
//!
//! Passes over `f32` stores run as three phases of a team (team.rs): the first and third sweeps by ranges of hands
//! (every operation there is per hand), the terminal kernels by batch and the river subtrees one by one. With the
//! `threads` feature the whole team (every thread of the pool) runs `iterate_n` or an exploitability measurement in
//! one go, a spinning barrier between phases; each hand's arithmetic is the same whichever thread runs it, so results
//! are identical to the sequential build. The 16-bit store keeps the general sweeps below.

use crate::game::{Deal, Game, Node, Region, CHANCE, DECISION, FOLD, SHOWDOWN};
use crate::kernels::{self, KernBuf};
use crate::store::{Disc, Slot, Store};
use crate::team::Team;
use std::sync::Mutex;

#[cfg(feature = "threads")]
use rayon::prelude::*;

const NONE: u32 = u32::MAX;

/// One solver at a time uses the thread pool: a team's threads spin at its barriers, so two runs broadcast into the
/// same pool at once could each hold threads the other waits for (in the browser one solve runs at a time anyway;
/// native tests run concurrently).
#[cfg(feature = "threads")]
static POOL: Mutex<()> = Mutex::new(());
#[cfg(feature = "threads")]
fn pool_guard() -> std::sync::MutexGuard<'static, ()> {
    POOL.lock().unwrap_or_else(|e| e.into_inner())
}
#[cfg(not(feature = "threads"))]
struct NoPool;
#[cfg(not(feature = "threads"))]
fn pool_guard() -> NoPool {
    NoPool
}

/* Profiling (feature "prof"): time spent per sweep, from Instant natively and performance.now() in wasm */
#[cfg(feature = "prof")]
pub mod prof {
    use std::sync::atomic::{AtomicU64, Ordering};
    pub static NS: [AtomicU64; 6] = [AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0)];
    #[cfg(target_arch = "wasm32")]
    #[wasm_bindgen::prelude::wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_namespace = performance)]
        fn now() -> f64;
    }
    #[cfg(not(target_arch = "wasm32"))]
    fn now() -> f64 {
        use std::sync::OnceLock;
        static T0: OnceLock<std::time::Instant> = OnceLock::new();
        T0.get_or_init(std::time::Instant::now).elapsed().as_secs_f64() * 1e3
    }
    pub fn start() -> f64 {
        now()
    }
    pub fn stop(i: usize, t: f64) {
        NS[i].fetch_add(((now() - t) * 1e6) as u64, Ordering::Relaxed);
    }
    /// Thread 0 of a team adds the time since `t` to sweep `i`; every thread gets a new start
    pub fn lap(tid: usize, i: usize, t: f64) -> f64 {
        if tid == 0 {
            stop(i, t);
        }
        start()
    }
    /// per team member: time spent waiting at barriers
    pub static WAIT: [AtomicU64; 32] = [const { AtomicU64::new(0) }; 32];
    pub fn wait(tid: usize, t: f64) {
        if tid < 32 {
            WAIT[tid].fetch_add(((now() - t) * 1e6) as u64, Ordering::Relaxed);
        }
    }
    /// ms waited at barriers per team member since the last call
    pub fn take_wait() -> Vec<f64> {
        WAIT.iter().map(|x| x.swap(0, Ordering::Relaxed) as f64 / 1e6).collect()
    }
    /// ms per sweep since the last call: top down, terminal masses, terminal values, bottom up, chance, exploitability
    pub fn take() -> Vec<f64> {
        NS.iter().map(|x| x.swap(0, Ordering::Relaxed) as f64 / 1e6).collect()
    }
}
#[cfg(feature = "prof")]
macro_rules! timed {
    ($i:expr, $e:expr) => {{
        let t = prof::start();
        let r = $e;
        prof::stop($i, t);
        r
    }};
}
#[cfg(not(feature = "prof"))]
macro_rules! timed {
    ($i:expr, $e:expr) => {
        $e
    };
}

/// Prints and resets the sweep times (feature "prof"; does nothing otherwise).
pub fn print_profile() {
    #[cfg(feature = "prof")]
    {
        let names = ["top down", "masses", "term values", "bottom up", "chance", "exploit"];
        for (name, ms) in names.iter().zip(prof::take()) {
            println!("  {:12} {:8.1} ms", name, ms);
        }
        let w: Vec<String> = prof::take_wait().iter().take_while(|&&x| x > 0.0).map(|x| format!("{:.1}", x)).collect();
        println!("  barrier waits per member (ms): {}", w.join(" "));
    }
}

/// Reach-vector slots and terminal kernels of one region, for one traversing player.
struct Plan {
    self_slot: Vec<u32>,
    opp_slot: Vec<u32>,
    nslots: usize,
    /// per terminal node: its kernel (kernels are numbered so that each batch is a contiguous run)
    kern_of: Vec<u32>,
    /// per kernel: the opponent-reach slot it reads
    kern_slot: Vec<u32>,
    /// (showdown, first kernel, kernel count ≤ 4)
    batches: Vec<(bool, usize, usize)>,
}

impl Plan {
    fn new(reg: &Region, p: usize) -> Plan {
        let nn = reg.nodes.len();
        let mut self_slot = vec![NONE; nn];
        let mut opp_slot = vec![NONE; nn];
        self_slot[0] = 0;
        opp_slot[0] = 1;
        let mut nslots = 2usize;
        for x in 0..nn {
            let nd = &reg.nodes[x];
            if nd.kind != DECISION {
                continue;
            }
            for &c in &nd.kids {
                let c = c as usize;
                let ck = reg.nodes[c].kind;
                if nd.player as usize == p {
                    opp_slot[c] = opp_slot[x];
                    // own reach matters only where someone decides again
                    if ck == DECISION || ck == CHANCE {
                        self_slot[c] = nslots as u32;
                        nslots += 1;
                    }
                } else {
                    self_slot[c] = self_slot[x];
                    opp_slot[c] = nslots as u32;
                    nslots += 1;
                }
            }
        }
        // one kernel per distinct opponent reach that terminals read; showdown kernels first, then fold-only ones
        let mut by_slot = vec![(NONE, false); nslots];
        let mut order: Vec<u32> = Vec::new();
        for x in 0..nn {
            let kind = reg.nodes[x].kind;
            if kind == FOLD || kind == SHOWDOWN {
                let s = opp_slot[x] as usize;
                if by_slot[s].0 == NONE {
                    by_slot[s].0 = 0;
                    order.push(s as u32);
                }
                if kind == SHOWDOWN {
                    by_slot[s].1 = true;
                }
            }
        }
        let mut kern_slot = Vec::with_capacity(order.len());
        let mut batches = Vec::new();
        for sd in [true, false] {
            let start = kern_slot.len();
            for &s in &order {
                if by_slot[s as usize].1 == sd {
                    by_slot[s as usize].0 = kern_slot.len() as u32;
                    kern_slot.push(s);
                }
            }
            let mut b = start;
            while b < kern_slot.len() {
                let len = (kern_slot.len() - b).min(4);
                batches.push((sd, b, len));
                b += len;
            }
        }
        let mut kern_of = vec![NONE; nn];
        for x in 0..nn {
            let kind = reg.nodes[x].kind;
            if kind == FOLD || kind == SHOWDOWN {
                kern_of[x] = by_slot[opp_slot[x] as usize].0;
            }
        }
        Plan { self_slot, opp_slot, nslots, kern_of, kern_slot, batches }
    }
    fn nkern(&self) -> usize {
        self.kern_slot.len()
    }
}

/// Working memory for passes over one region (sized for the largest region it serves).
struct Scratch {
    slots: Vec<f32>,
    vals: Vec<f32>,
    vals2: Vec<f32>,
    st: Vec<f32>,
    cur: Vec<f32>,
    tmp: Vec<f32>,
    sum: Vec<f32>,
    kall: Vec<f32>,
    kweak: Vec<f32>,
    ktie: Vec<f32>,
    kb: Mutex<KernBuf>,
}

impl Scratch {
    fn new(n: usize, nslots: usize, nnodes: usize, size: usize, max_k: usize, nkern: usize, ev: bool) -> Scratch {
        Scratch {
            slots: vec![0.0; nslots * n],
            vals: vec![0.0; nnodes * n],
            vals2: if ev { vec![0.0; nnodes * n] } else { Vec::new() },
            st: vec![0.0; size],
            cur: vec![0.0; max_k * n],
            tmp: vec![0.0; max_k * n],
            sum: vec![0.0; 2 * n],
            kall: vec![0.0; nkern * n],
            kweak: vec![0.0; nkern * n],
            ktie: vec![0.0; nkern * n],
            kb: Mutex::new(KernBuf::new(n)),
        }
    }
    fn bytes(&self) -> usize {
        4 * (self.slots.len()
            + self.vals.len()
            + self.vals2.len()
            + self.st.len()
            + self.cur.len()
            + self.tmp.len()
            + self.sum.len()
            + self.kall.len()
            + self.kweak.len()
            + self.ktie.len())
            + self.kb.lock().map_or(0, |k| k.bytes())
    }
}

#[derive(Clone, Copy)]
enum Mode {
    Cfr(Disc),
    /// average strategies: best response in `vals`, and with `ev` the average strategy's values in `vals2`
    Walk { ev: bool },
}

/// dst slot ← src slot ⊙ st (dst was allocated after src, so it sits higher)
#[inline]
fn slot_mul(slots: &mut [f32], n: usize, dst: u32, src: u32, st: &[f32]) {
    let (d, s) = (dst as usize, src as usize);
    debug_assert!(d > s);
    let (lo, hi) = slots.split_at_mut(d * n);
    kernels::mul(&mut hi[..n], &lo[s * n..(s + 1) * n], st);
}

/// Sweep 1: strategies (current, locked or average) and reach vectors.
#[allow(clippy::too_many_arguments)]
fn top_down(reg: &Region, plan: &Plan, store: &Store, lock: Option<(&[f32], &[usize])>, n: usize, p: usize, mode: Mode, scr: &mut Scratch) {
    let walk = matches!(mode, Mode::Walk { .. });
    let need_own = match mode {
        Mode::Cfr(_) => true,
        Mode::Walk { ev } => ev,
    };
    let Scratch { slots, st, cur, sum, .. } = scr;
    for (x, nd) in reg.nodes.iter().enumerate() {
        if nd.kind != DECISION {
            continue;
        }
        let own = nd.player as usize == p;
        if walk && own && !need_own {
            continue; // a best response needs no strategy of its own
        }
        let k = nd.k();
        let slot = Slot { off: nd.off, di: nd.di, k, n };
        if locked_rows(lock, nd, n).is_none() {
            let s = &mut st[nd.off..nd.off + k * n];
            if walk {
                store.average(slot, s, cur, sum);
            } else if store.current(slot).is_none() {
                store.strategy(slot, s, sum);
            }
        }
        let s = strategy_rows(store, st, lock, nd, n, walk);
        for (a, &c) in nd.kids.iter().enumerate() {
            let c = c as usize;
            let sa = &s[a * n..(a + 1) * n];
            if own {
                if !walk && plan.self_slot[c] != NONE {
                    slot_mul(slots, n, plan.self_slot[c], plan.self_slot[x], sa);
                }
            } else {
                slot_mul(slots, n, plan.opp_slot[c], plan.opp_slot[x], sa);
            }
        }
    }
}

/// A locked node's fixed strategy (k · n), if the node is locked
fn locked_rows<'a>(lock: Option<(&'a [f32], &[usize])>, nd: &Node, n: usize) -> Option<&'a [f32]> {
    let (l, offs) = lock?;
    let o = offs[nd.di];
    (o != usize::MAX).then(|| &l[o..o + nd.k() * n])
}

/// The strategy a pass plays at decision node `nd` (k · n): the locked one, else in a walk the average strategy
/// (which top_down put in `st`), else the current one, kept by the f32 store or computed into `st` by top_down.
fn strategy_rows<'a>(store: &'a Store, st: &'a [f32], lock: Option<(&'a [f32], &[usize])>, nd: &Node, n: usize, walk: bool) -> &'a [f32] {
    if let Some(l) = locked_rows(lock, nd, n) {
        return l;
    }
    let k = nd.k();
    if !walk {
        if let Some(c) = store.current(Slot { off: nd.off, di: nd.di, k, n }) {
            return c;
        }
    }
    &st[nd.off..nd.off + k * n]
}

/// Sweep 2: terminal values for player p.
fn terminals(reg: &Region, plan: &Plan, deal: &Deal, n: usize, p: usize, scr: &mut Scratch) {
    {
        let (sl, kern) = (Buf::of(&mut scr.slots), (Buf::of(&mut scr.kall), Buf::of(&mut scr.kweak), Buf::of(&mut scr.ktie)));
        let kb = scr.kb.get_mut().expect("kernel buffer lock");
        for b in 0..plan.batches.len() {
            // SAFETY: single-threaded, and the batches write disjoint rows
            timed!(1, unsafe { masses_batch(plan, deal, n, sl, b, kern, kb) });
        }
    }
    let Scratch { vals, kall, kweak, ktie, .. } = scr;
    #[cfg(feature = "prof")]
    let tv = prof::start();
    for (x, nd) in reg.nodes.iter().enumerate() {
        let k = plan.kern_of[x] as usize;
        let out = &mut vals[x * n..(x + 1) * n];
        match nd.kind {
            FOLD => kernels::scale(out, &kall[k * n..(k + 1) * n], nd.pay[p] as f32),
            SHOWDOWN => {
                let (win, lose, tie) = (nd.pay[3 * p], nd.pay[3 * p + 1], nd.pay[3 * p + 2]);
                // win · weak + lose · stronger + tie · tied, with stronger = all − weak − tied
                kernels::lin3(
                    out,
                    &kall[k * n..(k + 1) * n],
                    lose as f32,
                    &kweak[k * n..(k + 1) * n],
                    (win - lose) as f32,
                    &ktie[k * n..(k + 1) * n],
                    (tie - lose) as f32,
                );
            }
            _ => {}
        }
    }
    #[cfg(feature = "prof")]
    prof::stop(2, tv);
}

/// Sweep 3: node values bottom up, with the DCFR updates (Cfr) or best response / average values (Walk).
#[allow(clippy::too_many_arguments)]
fn bottom_up(reg: &Region, plan: &Plan, store: &mut Store, lock: Option<(&[f32], &[usize])>, n: usize, p: usize, mode: Mode, scr: &mut Scratch) {
    let Scratch { slots, vals, vals2, st, tmp, .. } = scr;
    for x in (0..reg.nodes.len()).rev() {
        let nd = &reg.nodes[x];
        if nd.kind != DECISION {
            continue;
        }
        let k = nd.k();
        let own = nd.player as usize == p;
        // children come after x in preorder
        let (lo, hi) = vals.split_at_mut((x + 1) * n);
        let out = &mut lo[x * n..];
        let base = (x + 1) * n;
        let mut rows: [&[f32]; kernels::MAX_K] = [&[]; kernels::MAX_K];
        for (a, row) in rows.iter_mut().enumerate().take(k) {
            let c = nd.kids[a] as usize;
            *row = &hi[c * n - base..(c + 1) * n - base];
        }
        let rows = &rows[..k];
        match mode {
            Mode::Cfr(d) => {
                if !own {
                    kernels::sum_rows(out, rows);
                } else if let Some(l) = locked_rows(lock, nd, n) {
                    kernels::weighted_sum(out, &kernels::rows_of(l, k, n, 0, n)[..k], rows);
                } else {
                    let slot = Slot { off: nd.off, di: nd.di, k, n };
                    let r = plan.self_slot[x] as usize;
                    store.update(slot, &st[nd.off..nd.off + k * n], rows, out, &slots[r * n..(r + 1) * n], &d, tmp);
                }
            }
            Mode::Walk { ev } => {
                if own {
                    kernels::max_rows(out, rows);
                } else {
                    kernels::sum_rows(out, rows);
                }
                if ev {
                    // the average strategy's values: a terminal child's sit in vals, the others' in vals2
                    let (lo2, hi2) = vals2.split_at_mut((x + 1) * n);
                    let out2 = &mut lo2[x * n..];
                    let mut rows2: [&[f32]; kernels::MAX_K] = [&[]; kernels::MAX_K];
                    for (a, row) in rows2.iter_mut().enumerate().take(k) {
                        let c = nd.kids[a] as usize;
                        let kind = reg.nodes[c].kind;
                        *row = if kind == FOLD || kind == SHOWDOWN { rows[a] } else { &hi2[c * n - base..(c + 1) * n - base] };
                    }
                    let rows2 = &rows2[..k];
                    if own {
                        kernels::weighted_sum(out2, &kernels::rows_of(strategy_rows(store, st, lock, nd, n, true), k, n, 0, n)[..k], rows2);
                    } else {
                        kernels::sum_rows(out2, rows2);
                    }
                }
            }
        }
    }
}

/* ---------- the team path: passes over f32 stores ---------- */

type Lock<'a> = Option<(&'a [f32], &'a [usize])>;

/// Raw view of a buffer shared by a team. Within a phase each thread reads and writes only what its claimed work
/// items own (its ranges of hands in every row, its batches' rows, its subtrees), so the slices it makes never overlap
/// another thread's writes; the team's barrier separates the phases.
struct Raw<T> {
    p: *mut T,
    len: usize,
}
impl<T> Clone for Raw<T> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<T> Copy for Raw<T> {}
// SAFETY: every dereference goes through `mut_at`/`at`, whose callers keep concurrent accesses disjoint (see above).
unsafe impl<T> Send for Raw<T> {}
unsafe impl<T> Sync for Raw<T> {}

impl<T> Raw<T> {
    fn of(v: &mut [T]) -> Raw<T> {
        Raw { p: v.as_mut_ptr(), len: v.len() }
    }
    /// # Safety
    /// Nothing else may access `[at, at + len)` while the slice lives.
    #[allow(clippy::mut_from_ref)]
    unsafe fn mut_at<'a>(self, at: usize, len: usize) -> &'a mut [T] {
        assert!(at + len <= self.len);
        std::slice::from_raw_parts_mut(self.p.add(at), len)
    }
    /// # Safety
    /// Nothing may write `[at, at + len)` while the slice lives.
    unsafe fn at<'a>(self, at: usize, len: usize) -> &'a [T] {
        assert!(at + len <= self.len);
        std::slice::from_raw_parts(self.p.add(at), len)
    }
}
type Buf = Raw<f32>;

/// The f32 store's regrets, strategy sums and current strategies as raw views
fn store_bufs(store: &mut Store) -> (Buf, Buf, Buf) {
    match store {
        Store::F32 { r, s, c } => (Buf::of(r), Buf::of(s), Buf::of(c)),
        Store::I16 { .. } => unreachable!("the team path needs the f32 store"),
    }
}

/// Hands per team member on a river (see `Solver::team_size`)
const TEAM_HANDS: usize = 192;

/// Hand ranges for phases 1 and 3, one per team member (each member keeps its range from pass to pass, so its part
/// of the store stays in its core's cache): whole SIMD blocks, as equal as they can be
fn ranges(n: usize, parts: usize) -> Vec<(usize, usize)> {
    let blocks = n.div_ceil(4);
    let parts = parts.clamp(1, blocks.max(1));
    (0..parts).map(|t| ((4 * (t * blocks / parts)).min(n), (4 * ((t + 1) * blocks / parts)).min(n))).collect()
}

/// `k` rows of `buf` (row a at `off + a · n`), cut to hands h0..h1
///
/// # Safety
/// Nothing may write those parts while the slices live.
unsafe fn rows_at<'a>(buf: Buf, off: usize, k: usize, n: usize, h0: usize, h1: usize) -> [&'a [f32]; kernels::MAX_K] {
    let mut rows: [&[f32]; kernels::MAX_K] = [&[]; kernels::MAX_K];
    for (a, row) in rows.iter_mut().enumerate().take(k) {
        *row = buf.at(off + a * n + h0, h1 - h0);
    }
    rows
}

/// The same, mutable
///
/// # Safety
/// Nothing else may access those parts while the slices live.
unsafe fn rows_at_mut<'a>(buf: Buf, off: usize, k: usize, n: usize, h0: usize, h1: usize) -> [&'a mut [f32]; kernels::MAX_K] {
    let mut rows: [&mut [f32]; kernels::MAX_K] = Default::default();
    for (a, row) in rows.iter_mut().enumerate().take(k) {
        *row = buf.mut_at(off + a * n + h0, h1 - h0);
    }
    rows
}

/// Phase 1 for hands h0..h1: the reach vectors, from the current strategies (Cfr) or the average ones (Walk, which
/// also leaves in `st` the average strategies phase 3 needs). Locked nodes play their locked strategy.
///
/// # Safety
/// Concurrent calls must have disjoint ranges; nothing else may access `slots` and `st`, or write the store, meanwhile.
#[allow(clippy::too_many_arguments)]
unsafe fn reach_range(reg: &Region, plan: &Plan, store: (Buf, Buf, Buf), st: Buf, lock: Lock, n: usize, p: usize, mode: Mode, slots: Buf, h0: usize, h1: usize) {
    let len = h1 - h0;
    let (_, s, c) = store;
    for (x, nd) in reg.nodes.iter().enumerate() {
        if nd.kind != DECISION {
            continue;
        }
        let own = nd.player as usize == p;
        let k = nd.k();
        let walk = match mode {
            Mode::Cfr(_) => false,
            // a best response needs no strategy of its own; the average strategy's value does
            Mode::Walk { ev } if own && !ev => continue,
            Mode::Walk { .. } => true,
        };
        let src = if let Some(l) = locked_rows(lock, nd, n) {
            kernels::rows_of(l, k, n, h0, h1)
        } else if walk {
            {
                let mut out = rows_at_mut(st, nd.off, k, n, h0, h1);
                kernels::average_rows(&mut out[..k], &rows_at(s, nd.off, k, n, h0, h1)[..k], &rows_at(c, nd.off, k, n, h0, h1)[..k]);
            }
            rows_at(st, nd.off, k, n, h0, h1)
        } else {
            rows_at(c, nd.off, k, n, h0, h1)
        };
        if walk && own {
            continue; // the player's own reach plays no part in a best response
        }
        for (a, &ch) in nd.kids.iter().enumerate() {
            let ch = ch as usize;
            let (dst, from) = if own { (plan.self_slot[ch], plan.self_slot[x]) } else { (plan.opp_slot[ch], plan.opp_slot[x]) };
            if dst == NONE {
                continue;
            }
            // a child's slot was allocated after its parent's: distinct rows
            kernels::mul(slots.mut_at(dst as usize * n + h0, len), slots.at(from as usize * n + h0, len), src[a]);
        }
    }
}

/// Phase 2: one batch of terminal kernels, writing its kernels' rows of the mass buffers.
///
/// # Safety
/// Nothing else may access those rows, or write `slots`, meanwhile.
unsafe fn masses_batch(plan: &Plan, deal: &Deal, n: usize, slots: Buf, b: usize, kern: (Buf, Buf, Buf), kb: &mut KernBuf) {
    let (sd, first, len) = plan.batches[b];
    let mut reach: [&[f32]; 4] = [&[]; 4];
    let mut alls: [&mut [f32]; 4] = Default::default();
    let mut weaks: [&mut [f32]; 4] = Default::default();
    let mut ties: [&mut [f32]; 4] = Default::default();
    for j in 0..len {
        let k = first + j;
        reach[j] = slots.at(plan.kern_slot[k] as usize * n, n);
        alls[j] = kern.0.mut_at(k * n, n);
        if sd {
            weaks[j] = kern.1.mut_at(k * n, n);
            ties[j] = kern.2.mut_at(k * n, n);
        }
    }
    let wl = if sd { len } else { 0 };
    kernels::masses(deal, n, &reach[..len], sd, kb, &mut alls[..len], &mut weaks[..wl], &mut ties[..wl]);
}

/// Phase 3 for hands h0..h1: terminal values, then node values bottom up with the DCFR updates (Cfr), or the best
/// response and, with `ev`, the average strategy's values in `vals2` (Walk).
///
/// # Safety
/// Concurrent calls must have disjoint ranges; nothing else may access `vals`, `vals2` and the store, or write `slots`,
/// `st` and the masses, meanwhile.
#[allow(clippy::too_many_arguments)]
unsafe fn update_range(
    reg: &Region,
    plan: &Plan,
    lock: Lock,
    n: usize,
    p: usize,
    mode: Mode,
    bufs: (Buf, Buf, Buf, Buf),
    store: (Buf, Buf, Buf),
    kern: (&[f32], &[f32], &[f32]),
    h0: usize,
    h1: usize,
) {
    let (vals, vals2, slots, st) = bufs;
    let (r, s, c) = store;
    let (kall, kweak, ktie) = kern;
    let len = h1 - h0;
    for (x, nd) in reg.nodes.iter().enumerate() {
        if nd.kind != FOLD && nd.kind != SHOWDOWN {
            continue;
        }
        let k = plan.kern_of[x] as usize;
        let (k0, k1) = (k * n + h0, k * n + h1);
        let out = vals.mut_at(x * n + h0, len);
        if nd.kind == FOLD {
            kernels::scale(out, &kall[k0..k1], nd.pay[p] as f32);
        } else {
            let (win, lose, tie) = (nd.pay[3 * p], nd.pay[3 * p + 1], nd.pay[3 * p + 2]);
            // win · weak + lose · stronger + tie · tied, with stronger = all − weak − tied
            kernels::lin3(out, &kall[k0..k1], lose as f32, &kweak[k0..k1], (win - lose) as f32, &ktie[k0..k1], (tie - lose) as f32);
        }
    }
    for x in (0..reg.nodes.len()).rev() {
        let nd = &reg.nodes[x];
        if nd.kind != DECISION {
            continue;
        }
        let k = nd.k();
        let own = nd.player as usize == p;
        let mut rows: [&[f32]; kernels::MAX_K] = [&[]; kernels::MAX_K];
        for (a, row) in rows.iter_mut().enumerate().take(k) {
            *row = vals.at(nd.kids[a] as usize * n + h0, len);
        }
        let rows = &rows[..k];
        // children come after x in preorder: the node's row is not among theirs
        let out = vals.mut_at(x * n + h0, len);
        match mode {
            Mode::Cfr(d) => {
                if !own {
                    kernels::sum_rows(out, rows);
                } else if let Some(l) = locked_rows(lock, nd, n) {
                    kernels::weighted_sum(out, &kernels::rows_of(l, k, n, h0, h1)[..k], rows);
                } else {
                    let mut rr = rows_at_mut(r, nd.off, k, n, h0, h1);
                    let mut sr = rows_at_mut(s, nd.off, k, n, h0, h1);
                    let mut cr = rows_at_mut(c, nd.off, k, n, h0, h1);
                    let reach = slots.at(plan.self_slot[x] as usize * n + h0, len);
                    kernels::update_fused(&mut rr[..k], &mut sr[..k], &mut cr[..k], rows, out, reach, d.dp, d.dn, d.ds);
                }
            }
            Mode::Walk { ev } => {
                if own {
                    kernels::max_rows(out, rows);
                } else {
                    kernels::sum_rows(out, rows);
                }
                if ev {
                    // the average strategy's values: a terminal child's are its values, the others' sit in vals2
                    let mut rows2: [&[f32]; kernels::MAX_K] = [&[]; kernels::MAX_K];
                    for (a, row) in rows2.iter_mut().enumerate().take(k) {
                        let ch = nd.kids[a] as usize;
                        let kind = reg.nodes[ch].kind;
                        *row = if kind == FOLD || kind == SHOWDOWN { rows[a] } else { vals2.at(ch * n + h0, len) };
                    }
                    let out2 = vals2.mut_at(x * n + h0, len);
                    if !own {
                        kernels::sum_rows(out2, &rows2[..k]);
                    } else if let Some(l) = locked_rows(lock, nd, n) {
                        kernels::weighted_sum(out2, &kernels::rows_of(l, k, n, h0, h1)[..k], &rows2[..k]);
                    } else {
                        kernels::weighted_sum(out2, &rows_at(st, nd.off, k, n, h0, h1)[..k], &rows2[..k]);
                    }
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Job {
    /// `count` iterations after iteration `t0`
    Cfr { t0: u32, count: u32 },
    /// the best responses (and with `ev` the average strategies' values) for the exploitability
    Walk { ev: bool },
    /// player p's values with both players on their average strategies (and p's best response), for node_values
    Values { p: usize },
}

/// The average strategies' values at a river subtree's root: the second row of values, or, when the subtree is a
/// lone terminal (a river dealt after an all-in), its only row (walks write no second row for terminals)
fn ev_row<'s>(rg: &Region, vals: &'s [f32], vals2: &'s [f32], n: usize) -> &'s [f32] {
    if matches!(rg.nodes[0].kind, FOLD | SHOWDOWN) {
        &vals[..n]
    } else {
        &vals2[..n]
    }
}

/// What a team reads and writes in one run (an `iterate_n` call or an exploitability measurement)
struct Run<'a> {
    g: &'a Game,
    plans: &'a [[Plan; 2]],
    lock: Lock<'a>,
    team: &'a Team,
    rs: &'a [(usize, usize)],
    root: (Buf, Buf, Buf),
    slots: Buf,
    vals: Buf,
    vals2: Buf,
    st: Buf,
    kern: (Buf, Buf, Buf),
    kbs: &'a [Mutex<KernBuf>],
    inst: Raw<Store>,
    inst_out: Buf,
    inst_out2: Buf,
    pool: &'a [Mutex<Scratch>],
    red: &'a Mutex<(Vec<f64>, Vec<f64>)>,
    chance_node: &'a [usize],
    /// per player: Σ w · best response and Σ w · average-strategy value at the root
    sums: &'a Mutex<[(f64, f64); 2]>,
}

impl Run<'_> {
    /// One team member's part of the run
    fn work(&self, tid: usize, job: Job) {
        match job {
            Job::Cfr { t0, count } => {
                for i in 1..=count {
                    let d = Disc::at(t0 + i);
                    for p in 0..2 {
                        self.pass(tid, p, Mode::Cfr(d));
                    }
                }
            }
            Job::Walk { ev } => {
                for p in 0..2 {
                    if self.g.lock_player != Some(p) {
                        self.pass(tid, p, Mode::Walk { ev });
                    }
                }
            }
            Job::Values { p } => self.pass(tid, p, Mode::Walk { ev: true }),
        }
    }

    fn pass(&self, tid: usize, p: usize, mode: Mode) {
        let (g, team) = (self.g, self.team);
        let n = g.n;
        let (reg, plan) = (&g.regions[0], &self.plans[0][p]);
        #[cfg(feature = "prof")]
        let t = prof::start();
        // phase 1: reach vectors, each member over its range of hands
        if let Some(&(h0, h1)) = self.rs.get(tid) {
            // SAFETY: this thread owns hands h0..h1 of every row in this phase
            unsafe {
                self.slots.mut_at(h0, h1 - h0).copy_from_slice(&g.w[p][h0..h1]);
                self.slots.mut_at(n + h0, h1 - h0).copy_from_slice(&g.w[1 - p][h0..h1]);
                reach_range(reg, plan, self.root, self.st, self.lock, n, p, mode, self.slots, h0, h1);
            }
        }
        #[cfg(feature = "prof")]
        let tb = prof::start();
        team.barrier(|| {});
        #[cfg(feature = "prof")]
        prof::wait(tid, tb);
        #[cfg(feature = "prof")]
        let t = prof::lap(tid, 0, t);
        // phase 2: terminal kernels by batch, and the river subtrees
        let (nb, ni) = (plan.batches.len(), g.instances.len());
        while let Some(i) = team.claim(nb + ni) {
            if i < nb {
                let mut kb = self.kbs[tid].lock().expect("kernel buffer lock");
                // SAFETY: a batch writes only its own kernels' rows; nothing writes the slots in this phase
                unsafe { masses_batch(plan, &g.root_deal, n, self.slots, i, self.kern, &mut kb) };
            } else {
                // SAFETY: each subtree is claimed once and works in its own store, scratch and output rows
                unsafe { self.instance(tid, i - nb, p, mode) };
            }
        }
        #[cfg(feature = "prof")]
        let tb = prof::start();
        team.barrier(|| {
            if ni > 0 {
                self.reduce_chances(matches!(mode, Mode::Walk { ev: true }));
            }
        });
        #[cfg(feature = "prof")]
        prof::wait(tid, tb);
        #[cfg(feature = "prof")]
        let t = prof::lap(tid, 1, t);
        // phase 3: values and updates, each member over its range of hands
        if let Some(&(h0, h1)) = self.rs.get(tid) {
            // SAFETY: nothing writes the masses in this phase
            let kern = unsafe { (self.kern.0.at(0, self.kern.0.len), self.kern.1.at(0, self.kern.1.len), self.kern.2.at(0, self.kern.2.len)) };
            {
                // SAFETY: this thread owns hands h0..h1 of every row in this phase
                unsafe { update_range(reg, plan, self.lock, n, p, mode, (self.vals, self.vals2, self.slots, self.st), self.root, kern, h0, h1) };
            }
        }
        #[cfg(feature = "prof")]
        let tb = prof::start();
        team.barrier(|| {
            if let Mode::Walk { ev } = mode {
                self.record(p, ev);
            }
        });
        #[cfg(feature = "prof")]
        prof::wait(tid, tb);
        #[cfg(feature = "prof")]
        prof::lap(tid, if matches!(mode, Mode::Walk { .. }) { 5 } else { 3 }, t);
    }

    /// One river subtree (chance node × representative card) for player p, into its row of `inst_out` (`inst_out2`)
    ///
    /// # Safety
    /// Subtree `i` must not be in use by another thread.
    unsafe fn instance(&self, tid: usize, i: usize, p: usize, mode: Mode) {
        let g = self.g;
        let n = g.n;
        let ins = &g.instances[i];
        let deal = &g.deals[ins.deal];
        let x = self.chance_node[ins.chance];
        let r = g.chances[ins.chance].region;
        let root_plan = &self.plans[0][p];
        let (rs, ro) = (root_plan.self_slot[x] as usize, root_plan.opp_slot[x] as usize);
        let mut guard = self.pool[tid].lock().expect("scratch lock");
        let scr = &mut *guard;
        scr.slots[..n].copy_from_slice(self.slots.at(rs * n, n));
        scr.slots[n..2 * n].copy_from_slice(self.slots.at(ro * n, n));
        for &b in &deal.blocked {
            scr.slots[b as usize] = 0.0;
            scr.slots[n + b as usize] = 0.0;
        }
        let store = &mut self.inst.mut_at(i, 1)[0];
        let (rg, pl) = (&g.regions[r], &self.plans[r][p]);
        // the root's sweeps over all hands: this subtree is one work item
        let sb = store_bufs(store);
        let (slots, st) = (Buf::of(&mut scr.slots), Buf::of(&mut scr.st));
        reach_range(rg, pl, sb, st, None, n, p, mode, slots, 0, n);
        let kern = (Buf::of(&mut scr.kall), Buf::of(&mut scr.kweak), Buf::of(&mut scr.ktie));
        {
            let kb = scr.kb.get_mut().expect("kernel buffer lock");
            for b in 0..pl.batches.len() {
                masses_batch(pl, deal, n, slots, b, kern, kb);
            }
        }
        let bufs = (Buf::of(&mut scr.vals), Buf::of(&mut scr.vals2), slots, st);
        update_range(rg, pl, None, n, p, mode, bufs, sb, (&scr.kall, &scr.kweak, &scr.ktie), 0, n);
        self.inst_out.mut_at(i * n, n).copy_from_slice(&scr.vals[..n]);
        if matches!(mode, Mode::Walk { ev: true }) {
            self.inst_out2.mut_at(i * n, n).copy_from_slice(ev_row(rg, &scr.vals, &scr.vals2, n));
        }
    }

    /// Serial step after phase 2 on a turn game: each chance node's values, its dealt cards' summed in card order
    /// (each representative with its mirrors) and divided by the number of cards that can come
    fn reduce_chances(&self, ev: bool) {
        #[cfg(feature = "prof")]
        let t = prof::start();
        let g = self.g;
        let n = g.n;
        let mut guard = self.red.lock().expect("reduction lock");
        let (red, red2) = &mut *guard;
        let nd_deals = g.deals.len();
        let inv = 1.0 / g.divisor;
        for (ci, &x) in self.chance_node.iter().enumerate() {
            red.fill(0.0);
            red2.fill(0.0);
            for d in 0..nd_deals {
                let i = ci * nd_deals + d;
                // SAFETY: serial step: no other thread runs
                let v = unsafe { self.inst_out.at(i * n, n) };
                for j in 0..n {
                    red[j] += v[j] as f64;
                }
                for m in &g.deals[d].mirrors {
                    for j in 0..n {
                        red[m[j] as usize] += v[j] as f64;
                    }
                }
                if ev {
                    let v2 = unsafe { self.inst_out2.at(i * n, n) };
                    for j in 0..n {
                        red2[j] += v2[j] as f64;
                    }
                    for m in &g.deals[d].mirrors {
                        for j in 0..n {
                            red2[m[j] as usize] += v2[j] as f64;
                        }
                    }
                }
            }
            let out = unsafe { self.vals.mut_at(x * n, n) };
            for j in 0..n {
                out[j] = (red[j] * inv) as f32;
            }
            if ev {
                let out2 = unsafe { self.vals2.mut_at(x * n, n) };
                for j in 0..n {
                    out2[j] = (red2[j] * inv) as f32;
                }
            }
        }
        #[cfg(feature = "prof")]
        prof::stop(4, t);
    }

    /// Serial step after a walk pass: the root values weighted by player p's range
    fn record(&self, p: usize, ev: bool) {
        let g = self.g;
        let n = g.n;
        let w = &g.w64[p];
        // SAFETY: serial step: no other thread runs
        let v = unsafe { self.vals.at(0, n) };
        let br: f64 = (0..n).map(|i| w[i] * v[i] as f64).sum();
        let e: f64 = if ev {
            let v2 = unsafe { self.vals2.at(0, n) };
            (0..n).map(|i| w[i] * v2[i] as f64).sum()
        } else {
            0.0
        };
        self.sums.lock().expect("sums lock")[p] = (br, e);
    }
}

pub struct Solver {
    pub g: Game,
    plans: Vec<[Plan; 2]>,
    root: Store,
    inst: Vec<Store>,
    scr_root: Scratch,
    /// scratch for the river subtrees, one per worker
    pool: Vec<Mutex<Scratch>>,
    /// the river subtrees' scratch dimensions (slots, nodes, storage, kernels), for growing the pool
    pool_dims: (usize, usize, usize, usize),
    /// kernel buffers for the root region's terminal kernels, one per worker
    kb_pool: Vec<Mutex<KernBuf>>,
    inst_out: Vec<f32>,
    inst_out2: Vec<f32>,
    red: Mutex<(Vec<f64>, Vec<f64>)>,
    /// per chance node: its index in the root region
    chance_node: Vec<usize>,
    pub t: u32,
    snap: Option<(Store, Vec<Store>)>,
    /// exploitability needs the average strategy's values (not constant-sum, or a player is locked)
    need_ev: bool,
}

impl Solver {
    pub fn new(g: Game, compressed: bool) -> Solver {
        let n = g.n;
        let plans: Vec<[Plan; 2]> = g.regions.iter().map(|r| [Plan::new(r, 0), Plan::new(r, 1)]).collect();
        let need_ev = !(g.constant_sum.is_some() && g.lock_player.is_none());
        let sizes = |rs: &[usize]| {
            let mut m = (0usize, 0usize, 0usize, 0usize);
            for &r in rs {
                let reg = &g.regions[r];
                for pl in &plans[r] {
                    m.0 = m.0.max(pl.nslots);
                    m.3 = m.3.max(pl.nkern());
                }
                m.1 = m.1.max(reg.nodes.len());
                m.2 = m.2.max(reg.size);
            }
            m
        };
        let (s0, nn0, sz0, k0) = sizes(&[0]);
        let scr_root = Scratch::new(n, s0, nn0, sz0, g.max_k, k0, true);
        let river_regions: Vec<usize> = g.chances.iter().map(|c| c.region).collect();
        let pool_dims = sizes(&river_regions);
        let ks = |reg: &Region| -> Vec<(usize, usize)> { reg.nodes.iter().filter(|nd| nd.kind == DECISION).map(|nd| (nd.off, nd.k())).collect() };
        let root = Store::new(g.regions[0].size, g.regions[0].ndec, compressed, &ks(&g.regions[0]), n);
        let inst: Vec<Store> = g
            .instances
            .iter()
            .map(|ins| {
                let reg = &g.regions[g.chances[ins.chance].region];
                Store::new(reg.size, reg.ndec, compressed, &ks(reg), n)
            })
            .collect();
        let mut chance_node = vec![0usize; g.chances.len()];
        for (x, nd) in g.regions[0].nodes.iter().enumerate() {
            if nd.kind == CHANCE {
                chance_node[nd.chance] = x;
            }
        }
        let ni = g.instances.len();
        let mut s = Solver {
            plans,
            root,
            inst,
            scr_root,
            pool: Vec::new(),
            pool_dims,
            kb_pool: Vec::new(),
            inst_out: vec![0.0; ni * n],
            inst_out2: vec![0.0; ni * n],
            red: Mutex::new((vec![0.0; n], vec![0.0; n])),
            chance_node,
            t: 0,
            snap: None,
            need_ev,
            g,
        };
        s.ensure_workers(Self::workers());
        s
    }

    /// Threads in the current pool (1 without the `threads` feature)
    #[cfg(feature = "threads")]
    fn threads() -> usize {
        rayon::current_num_threads().max(1)
    }
    #[cfg(not(feature = "threads"))]
    fn threads() -> usize {
        1
    }
    /// Scratch sets the parallel parts need: one per pool thread, and one for a caller outside the pool
    fn workers() -> usize {
        if cfg!(feature = "threads") {
            Self::threads() + 1
        } else {
            1
        }
    }
    fn ensure_workers(&mut self, w: usize) {
        let n = self.g.n;
        while self.kb_pool.len() < w {
            self.kb_pool.push(Mutex::new(KernBuf::new(n)));
        }
        if !self.g.instances.is_empty() {
            let (s1, nn1, sz1, k1) = self.pool_dims;
            while self.pool.len() < w {
                self.pool.push(Mutex::new(Scratch::new(n, s1, nn1, sz1, self.g.max_k, k1, true)));
            }
        }
    }

    /// Bytes held: storage, snapshot and scratch.
    pub fn memory(&self) -> usize {
        let stores = self.root.bytes() + self.inst.iter().map(|s| s.bytes()).sum::<usize>();
        let snap = self.snap.as_ref().map_or(0, |(r, v)| r.bytes() + v.iter().map(|s| s.bytes()).sum::<usize>());
        let scr = self.scr_root.bytes()
            + self.pool.iter().map(|m| m.lock().map_or(0, |s| s.bytes())).sum::<usize>()
            + self.kb_pool.iter().map(|m| m.lock().map_or(0, |k| k.bytes())).sum::<usize>();
        stores + snap + scr + 4 * (self.inst_out.len() + self.inst_out2.len()) + 16 * self.g.n
    }

    /// The node storage alone (regrets, strategy sums and, in f32, the current strategies).
    pub fn storage(&self) -> usize {
        self.root.bytes() + self.inst.iter().map(|s| s.bytes()).sum::<usize>()
    }

    /// One DCFR iteration: OOP's pass, then IP's.
    pub fn iterate(&mut self) {
        self.iterate_n(1);
    }

    /// `count` DCFR iterations.
    pub fn iterate_n(&mut self, count: u32) {
        if count == 0 {
            return;
        }
        let _pool = pool_guard();
        if matches!(self.root, Store::F32 { .. }) {
            self.run(Job::Cfr { t0: self.t, count });
            self.t += count;
        } else {
            for _ in 0..count {
                self.t += 1;
                let d = Disc::at(self.t);
                for p in 0..2 {
                    self.pass(p, Mode::Cfr(d));
                }
            }
        }
    }

    /// Team size for this game: on a river about one thread per `TEAM_HANDS` hands, on a turn one per river subtree,
    /// within the pool's threads (more members than work only add waiting at the barriers)
    fn team_size(&self) -> usize {
        let threads = Self::threads();
        let work = if self.g.instances.is_empty() { self.g.n.div_ceil(TEAM_HANDS) } else { self.g.instances.len() };
        work.clamp(1, threads)
    }

    /// Runs a job on the team: with the `threads` feature and a team of more than one, on that many threads of the
    /// pool (one broadcast for the whole job), else on this thread alone.
    fn run(&mut self, job: Job) -> [(f64, f64); 2] {
        let size = self.team_size();
        self.ensure_workers(Self::workers().max(size + 1));
        let n = self.g.n;
        let rs = ranges(n, size);
        let team = Team::new(size);
        let sums = Mutex::new([(0.0, 0.0); 2]);
        let Solver { g, plans, root, inst, scr_root, pool, kb_pool, inst_out, inst_out2, red, chance_node, .. } = self;
        let lock: Lock = if g.lock_player.is_some() { Some((&g.lock[..], &g.lock_off[..])) } else { None };
        let run = Run {
            g,
            plans,
            lock,
            team: &team,
            rs: &rs,
            root: store_bufs(root),
            slots: Buf::of(&mut scr_root.slots),
            vals: Buf::of(&mut scr_root.vals),
            vals2: Buf::of(&mut scr_root.vals2),
            st: Buf::of(&mut scr_root.st),
            kern: (Buf::of(&mut scr_root.kall), Buf::of(&mut scr_root.kweak), Buf::of(&mut scr_root.ktie)),
            kbs: kb_pool,
            inst: Raw::of(inst),
            inst_out: Buf::of(inst_out),
            inst_out2: Buf::of(inst_out2),
            pool,
            red,
            chance_node,
            sums: &sums,
        };
        #[cfg(feature = "threads")]
        if size > 1 {
            rayon::broadcast(|ctx| {
                if ctx.index() < size {
                    run.work(ctx.index(), job);
                }
            });
            return sums.into_inner().expect("sums lock");
        }
        run.work(0, job);
        sums.into_inner().expect("sums lock")
    }

    /// A pass over 16-bit stores: the general sweeps, sequential over the root region (the 16-bit updates scale each
    /// node by its largest entry, so they do not split by hands), with the river subtrees in parallel.
    fn pass(&mut self, p: usize, mode: Mode) {
        let Solver { g, plans, root, inst, scr_root, pool, inst_out, inst_out2, red, chance_node, .. } = self;
        let n = g.n;
        let reg = &g.regions[0];
        let plan = &plans[0][p];
        scr_root.slots[..n].copy_from_slice(&g.w[p]);
        scr_root.slots[n..2 * n].copy_from_slice(&g.w[1 - p]);
        let lock: Lock = if g.lock_player.is_some() { Some((&g.lock[..], &g.lock_off[..])) } else { None };
        timed!(0, top_down(reg, plan, root, lock, n, p, mode, scr_root));
        terminals(reg, plan, &g.root_deal, n, p, scr_root);
        if !g.instances.is_empty() {
            let ev = matches!(mode, Mode::Walk { ev: true });
            {
                let root_slots = &scr_root.slots;
                let body = |i: usize, store: &mut Store, out: &mut [f32], out2: &mut [f32], scr: &mut Scratch| {
                    let ins = &g.instances[i];
                    let deal = &g.deals[ins.deal];
                    let x = chance_node[ins.chance];
                    let r = g.chances[ins.chance].region;
                    let (rs, ro) = (plan.self_slot[x] as usize, plan.opp_slot[x] as usize);
                    scr.slots[..n].copy_from_slice(&root_slots[rs * n..(rs + 1) * n]);
                    scr.slots[n..2 * n].copy_from_slice(&root_slots[ro * n..(ro + 1) * n]);
                    for &b in &deal.blocked {
                        scr.slots[b as usize] = 0.0;
                        scr.slots[n + b as usize] = 0.0;
                    }
                    let (rg, pl) = (&g.regions[r], &plans[r][p]);
                    top_down(rg, pl, store, None, n, p, mode, scr);
                    terminals(rg, pl, deal, n, p, scr);
                    bottom_up(rg, pl, store, None, n, p, mode, scr);
                    out.copy_from_slice(&scr.vals[..n]);
                    if ev {
                        out2.copy_from_slice(ev_row(rg, &scr.vals, &scr.vals2, n));
                    }
                };
                #[cfg(feature = "threads")]
                {
                    let last = pool.len() - 1;
                    inst.par_iter_mut().zip(inst_out.par_chunks_mut(n)).zip(inst_out2.par_chunks_mut(n)).enumerate().for_each(
                        |(i, ((store, out), out2))| {
                            let w = rayon::current_thread_index().map_or(last, |t| t.min(last));
                            let mut scr = pool[w].lock().expect("scratch lock");
                            body(i, store, out, out2, &mut scr);
                        },
                    );
                }
                #[cfg(not(feature = "threads"))]
                {
                    let mut scr = pool[0].lock().expect("scratch lock");
                    for (i, ((store, out), out2)) in inst.iter_mut().zip(inst_out.chunks_mut(n)).zip(inst_out2.chunks_mut(n)).enumerate() {
                        body(i, store, out, out2, &mut scr);
                    }
                }
            }
            // chance nodes, as Run::reduce_chances
            let (red, red2) = red.get_mut().expect("reduction lock");
            let nd_deals = g.deals.len();
            let inv = 1.0 / g.divisor;
            for (ci, &x) in chance_node.iter().enumerate() {
                red.fill(0.0);
                red2.fill(0.0);
                for d in 0..nd_deals {
                    let i = ci * nd_deals + d;
                    let v = &inst_out[i * n..(i + 1) * n];
                    for j in 0..n {
                        red[j] += v[j] as f64;
                    }
                    for m in &g.deals[d].mirrors {
                        for j in 0..n {
                            red[m[j] as usize] += v[j] as f64;
                        }
                    }
                    if ev {
                        let v2 = &inst_out2[i * n..(i + 1) * n];
                        for j in 0..n {
                            red2[j] += v2[j] as f64;
                        }
                        for m in &g.deals[d].mirrors {
                            for j in 0..n {
                                red2[m[j] as usize] += v2[j] as f64;
                            }
                        }
                    }
                }
                for j in 0..n {
                    scr_root.vals[x * n + j] = (red[j] * inv) as f32;
                }
                if ev {
                    for j in 0..n {
                        scr_root.vals2[x * n + j] = (red2[j] * inv) as f32;
                    }
                }
            }
        }
        timed!(3, bottom_up(reg, plan, root, lock, n, p, mode, scr_root));
    }

    /// Exploitability in chips per compatible pair of hands, as river_cfr.js measures it: the players' average gain
    /// from best-responding to the other's average strategy (only the unlocked player's when one is locked).
    pub fn exploitability(&mut self) -> f64 {
        let n = self.g.n;
        let ev = self.need_ev;
        let _pool = pool_guard();
        let sums = if matches!(self.root, Store::F32 { .. }) {
            self.run(Job::Walk { ev })
        } else {
            let mut sums = [(0.0, 0.0); 2];
            for p in 0..2 {
                if self.g.lock_player == Some(p) {
                    continue;
                }
                self.pass(p, Mode::Walk { ev });
                let w = &self.g.w64[p];
                let br: f64 = (0..n).map(|i| w[i] * self.scr_root.vals[i] as f64).sum();
                let e: f64 = if ev { (0..n).map(|i| w[i] * self.scr_root.vals2[i] as f64).sum() } else { 0.0 };
                sums[p] = (br, e);
            }
            sums
        };
        let mut tot = 0.0f64;
        let mut np = 0usize;
        for (p, &(br, e)) in sums.iter().enumerate() {
            if self.g.lock_player == Some(p) {
                continue;
            }
            tot += br;
            if ev {
                tot -= e;
            }
            np += 1;
        }
        if !ev {
            // constant-sum: the two average-strategy values add up to K for every compatible pair
            tot -= self.g.constant_sum.unwrap_or(0.0) * self.g.sum_pairs;
        }
        if self.g.sum_pairs > 0.0 && np > 0 {
            tot / (np as f64 * self.g.sum_pairs)
        } else {
            0.0
        }
    }

    pub fn snapshot(&mut self) {
        match &mut self.snap {
            Some((r, v)) => {
                r.clone_from(&self.root);
                v.clone_from(&self.inst);
            }
            None => self.snap = Some((self.root.clone(), self.inst.clone())),
        }
    }

    /// Put back the last snapshot; false if there is none.
    pub fn restore(&mut self) -> bool {
        match &self.snap {
            Some((r, v)) => {
                self.root.clone_from(r);
                self.inst.clone_from(v);
                true
            }
            None => false,
        }
    }

    /// The root region's decision nodes in input order (their ids, ascending).
    pub fn root_decisions(&self) -> Vec<usize> {
        let mut ids: Vec<(usize, usize)> = self.g.regions[0].nodes.iter().enumerate().filter(|(_, nd)| nd.kind == DECISION).map(|(x, nd)| (nd.id, x)).collect();
        ids.sort();
        ids.into_iter().map(|(_, x)| x).collect()
    }

    /// A root decision node's average strategy (locked strategies as they are), k · n in internal hand order.
    pub fn average_at(&mut self, x: usize) -> Vec<f32> {
        let n = self.g.n;
        let nd = &self.g.regions[0].nodes[x];
        let k = nd.k();
        let mut out = vec![0.0f32; k * n];
        if self.g.lock_player.is_some() && self.g.lock_off[nd.di] != usize::MAX {
            let o = self.g.lock_off[nd.di];
            out.copy_from_slice(&self.g.lock[o..o + k * n]);
        } else {
            let slot = Slot { off: nd.off, di: nd.di, k, n };
            let scr = &mut self.scr_root;
            self.root.average(slot, &mut out, &mut scr.cur, &mut scr.sum);
        }
        out
    }

    /// Counterfactual values of the actions at root-region decision node `id` (input id) for the player to act
    /// there, with both players on their average strategies: k × n_js in the input's hand order. Each value is the
    /// player's expected payoff summed over the opponent's hands, weighted by their reach to the node (the player's
    /// own reach left out), as river_cfr.js's walk computes it; dividing by the compatible opponent reach gives the
    /// expected value of the action. None if `id` is not a decision node of the root region.
    pub fn node_values(&mut self, id: usize) -> Option<(usize, Vec<f32>)> {
        let x = self.g.regions[0].nodes.iter().position(|nd| nd.id == id && nd.kind == DECISION)?;
        let p = self.g.regions[0].nodes[x].player as usize;
        {
            let _pool = pool_guard();
            if matches!(self.root, Store::F32 { .. }) {
                self.run(Job::Values { p });
            } else {
                self.pass(p, Mode::Walk { ev: true });
            }
        }
        let (n, nj) = (self.g.n, self.g.n_js);
        let reg = &self.g.regions[0];
        let nd = &reg.nodes[x];
        let mut out = vec![0.0f32; nd.k() * nj];
        for (a, &ch) in nd.kids.iter().enumerate() {
            let ch = ch as usize;
            // a terminal child's values are in vals (walk mode writes no second row for terminals)
            let kind = reg.nodes[ch].kind;
            let row = if kind == FOLD || kind == SHOWDOWN { &self.scr_root.vals[ch * n..(ch + 1) * n] } else { &self.scr_root.vals2[ch * n..(ch + 1) * n] };
            for kj in 0..nj {
                out[a * nj + kj] = row[self.g.js_to_int[kj] as usize];
            }
        }
        Some((p, out))
    }

    /// Every root decision node's average strategy in input order, k × n_js each in the input's hand order.
    pub fn average_js(&mut self) -> Vec<f32> {
        let (n, nj) = (self.g.n, self.g.n_js);
        let mut out = Vec::new();
        for x in self.root_decisions() {
            let avg = self.average_at(x);
            let k = avg.len() / n;
            let base = out.len();
            out.resize(base + k * nj, 0.0);
            for a in 0..k {
                for kj in 0..nj {
                    out[base + a * nj + kj] = avg[a * n + self.g.js_to_int[kj] as usize];
                }
            }
        }
        out
    }
}
