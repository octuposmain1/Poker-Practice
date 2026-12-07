//! The game: a betting tree in a flat arena, the hands both players can hold, and the showdown order on each board.
//!
//! Input (all flat arrays, built in JavaScript by public/js/wasm_solver.js):
//! - `nodes`: four `i32` per node: kind (0 decision, 1 fold, 2 showdown, 3 chance), player (0 = OOP, 1 = IP; for a
//!   fold, the player who folded), first child index into `kids`, child count. Node 0 is the root; the tree is walked
//!   from it and every node must be reached exactly once.
//! - `pay`: six `f64` per node. Fold: `[value to OOP, value to IP]`. Showdown: `[OOP wins, OOP loses, tie]` as OOP's
//!   values, then the same three as IP's (`[w0, l0, t0, w1, l1, t1]`, each value to the player in that triple when
//!   that player wins / loses / ties). Values are chips (or ICM chip equivalents) relative to the start of the game.
//! - `cards`: two cards per hand; `score`: showdown score per hand on a five-card board (empty on a four-card board,
//!   where the river scores come from the evaluator); `w0`, `w1`: each player's starting weight per hand.
//! - A chance node deals the river on a four-card board: its single child is the root of the river subtree, which is
//!   instantiated once per representative card (see iso.rs). Chance nodes may not nest.

use crate::eval::eval;
use crate::iso::{self, SuitPerm};

pub const DECISION: u8 = 0;
pub const FOLD: u8 = 1;
pub const SHOWDOWN: u8 = 2;
pub const CHANCE: u8 = 3;
pub const NO_CARD: u8 = 255;

pub struct Node {
    pub kind: u8,
    pub player: u8,
    /// children, as indices into the region's `nodes` (empty for terminals and chance nodes)
    pub kids: Vec<u32>,
    pub pay: [f64; 6],
    /// decision nodes: offset of the node's `k · n` entries in its region's storage
    pub off: usize,
    /// decision nodes: index among the region's decision nodes
    pub di: usize,
    /// chance nodes: index into `Game::chances`
    pub chance: usize,
    /// the node's index in the input
    pub id: usize,
}

impl Node {
    #[inline]
    pub fn k(&self) -> usize {
        self.kids.len()
    }
}

/// A part of the tree with no chance node inside: the whole river tree, the turn's betting, or a river template.
/// `nodes` are in preorder, so every parent comes before its children.
pub struct Region {
    pub nodes: Vec<Node>,
    pub size: usize,
    pub ndec: usize,
}

/// The hands that can reach a showdown after a dealt card, in ascending score.
pub struct Deal {
    pub card: u8,
    /// hands (internal index) not holding the dealt card, by ascending score (ties in index order)
    pub ord: Vec<u32>,
    /// the two cards of each hand in `ord`
    pub ca: Vec<u8>,
    pub cb: Vec<u8>,
    /// tie groups as ranges of positions in `ord`
    pub groups: Vec<(u32, u32)>,
    /// hands holding the dealt card
    pub blocked: Vec<u32>,
    /// `ord` is 0, 1, …, n − 1
    pub identity: bool,
    /// the other cards of this card's orbit: hand i of this deal is hand `mirrors[m][i]` of that deal
    pub mirrors: Vec<Vec<u32>>,
    /// showdown score per hand (internal index); `i32::MIN` for blocked hands
    pub score: Vec<i32>,
}

pub struct Chance {
    /// the river template's region
    pub region: usize,
}

/// One river subtree to solve: a chance node with one representative card.
pub struct Instance {
    pub chance: usize,
    pub deal: usize,
}

pub struct Game {
    /// hands in the solver (the input's, plus any added to close them under the suit symmetries, with weight 0)
    pub n: usize,
    pub n_js: usize,
    pub ca: Vec<u8>,
    pub cb: Vec<u8>,
    pub w: [Vec<f32>; 2],
    pub w64: [Vec<f64>; 2],
    /// input hand k is internal hand `js_to_int[k]`
    pub js_to_int: Vec<u32>,
    pub board: Vec<u8>,
    pub regions: Vec<Region>,
    pub chances: Vec<Chance>,
    /// the root region's showdowns (river games) and folds
    pub root_deal: Deal,
    /// one per representative dealt card (turn games)
    pub deals: Vec<Deal>,
    pub instances: Vec<Instance>,
    /// dealt cards possible for one compatible pair of hands (44 on the turn)
    pub divisor: f64,
    /// Σ over card-compatible pairs of w0 · w1
    pub sum_pairs: f64,
    /// Some(K) when every terminal's two payoffs sum to K (chip EV)
    pub constant_sum: Option<f64>,
    pub lock_player: Option<usize>,
    /// fixed strategies (internal hand order) of the locked player's root decision nodes, `k · n` each
    pub lock: Vec<f32>,
    /// per root decision index: offset into `lock`, or `usize::MAX`
    pub lock_off: Vec<usize>,
    /// size of the suit symmetry group used (1 = none)
    pub group_size: usize,
    /// dealt cards in total (48 on the turn) and solved ones (representatives)
    pub cards_total: usize,
    pub max_k: usize,
    /// index by `iso::pair_key` → internal hand, or `u32::MAX`
    pub index: Vec<u32>,
}

pub struct Input<'a> {
    pub nodes: &'a [i32],
    pub kids: &'a [i32],
    pub pay: &'a [f64],
    pub cards: &'a [u8],
    pub score: &'a [i32],
    pub w0: &'a [f64],
    pub w1: &'a [f64],
    pub board: &'a [u8],
    pub iso: bool,
    pub lock_player: i32,
    pub lock: &'a [f64],
}

struct Raw {
    kind: u8,
    player: u8,
    kids: Vec<usize>,
}

fn err<T>(msg: String) -> Result<T, String> {
    Err(msg)
}

pub fn build(inp: &Input) -> Result<Game, String> {
    // ---------- board and hands ----------
    let board = inp.board.to_vec();
    if board.len() != 4 && board.len() != 5 {
        return err(format!("board must have 4 or 5 cards, got {}", board.len()));
    }
    let mut on_board = [false; 52];
    for &c in &board {
        if c >= 52 || on_board[c as usize] {
            return err(format!("bad board card {}", c));
        }
        on_board[c as usize] = true;
    }
    let river = board.len() == 5;
    if !inp.cards.len().is_multiple_of(2) {
        return err("cards must hold two cards per hand".into());
    }
    let n_js = inp.cards.len() / 2;
    if n_js == 0 {
        return err("no hands".into());
    }
    if inp.w0.len() != n_js || inp.w1.len() != n_js {
        return err(format!("weights: {} and {} for {} hands", inp.w0.len(), inp.w1.len(), n_js));
    }
    if river && inp.score.len() != n_js {
        return err(format!("river game: {} scores for {} hands", inp.score.len(), n_js));
    }
    if !river && !inp.score.is_empty() {
        return err("turn game: scores come from the evaluator; pass none".into());
    }
    let mut seen = vec![false; 52 * 52];
    for k in 0..n_js {
        let (a, b) = (inp.cards[2 * k], inp.cards[2 * k + 1]);
        if a >= 52 || b >= 52 || a == b || on_board[a as usize] || on_board[b as usize] {
            return err(format!("hand {}: cards {} {} are invalid or on the board", k, a, b));
        }
        let key = iso::pair_key(a, b);
        if seen[key] {
            return err(format!("hand {} is listed twice", k));
        }
        seen[key] = true;
        for &w in &[inp.w0[k], inp.w1[k]] {
            if w.is_nan() || w < 0.0 || !w.is_finite() {
                return err(format!("hand {}: weight {} is not a finite non-negative number", k, w));
            }
        }
    }

    // internal hand order: by score on the river (stable), the input's order (plus the symmetry closure) on the turn
    let mut order: Vec<usize> = (0..n_js).collect();
    if river {
        order.sort_by_key(|&k| inp.score[k]);
    }
    let mut ca: Vec<u8> = order.iter().map(|&k| inp.cards[2 * k]).collect();
    let mut cb: Vec<u8> = order.iter().map(|&k| inp.cards[2 * k + 1]).collect();
    let mut w64: [Vec<f64>; 2] = [order.iter().map(|&k| inp.w0[k]).collect(), order.iter().map(|&k| inp.w1[k]).collect()];
    let mut js_to_int = vec![0u32; n_js];
    for (i, &k) in order.iter().enumerate() {
        js_to_int[k] = i as u32;
    }

    // suit symmetries (turn games only: they merge dealt cards)
    let group: Vec<SuitPerm> = if !river && inp.iso {
        let mut wt = [vec![0.0f64; 52 * 52], vec![0.0f64; 52 * 52]];
        for i in 0..ca.len() {
            let key = iso::pair_key(ca[i], cb[i]);
            wt[0][key] = w64[0][i];
            wt[1][key] = w64[1][i];
        }
        iso::symmetry_group(&board, &wt)
    } else {
        vec![[0, 1, 2, 3]]
    };
    let mut index = vec![u32::MAX; 52 * 52];
    for i in 0..ca.len() {
        index[iso::pair_key(ca[i], cb[i])] = i as u32;
    }
    // close the hand list under the group (added hands have weight 0 for both players)
    let mut i = 0;
    while i < ca.len() {
        for perm in &group {
            let (a, b) = (iso::apply(ca[i], perm), iso::apply(cb[i], perm));
            let key = iso::pair_key(a, b);
            if index[key] == u32::MAX {
                index[key] = ca.len() as u32;
                ca.push(a);
                cb.push(b);
                w64[0].push(0.0);
                w64[1].push(0.0);
            }
        }
        i += 1;
    }
    let n = ca.len();
    let w: [Vec<f32>; 2] = [w64[0].iter().map(|&x| x as f32).collect(), w64[1].iter().map(|&x| x as f32).collect()];

    // Σ over compatible pairs of w0 · w1, by inclusion–exclusion over cards
    let sum_pairs = {
        let mut cw = [0.0f64; 52];
        let mut tot = 0.0;
        for j in 0..n {
            tot += w64[1][j];
            cw[ca[j] as usize] += w64[1][j];
            cw[cb[j] as usize] += w64[1][j];
        }
        (0..n).map(|i| w64[0][i] * (tot - cw[ca[i] as usize] - cw[cb[i] as usize] + w64[1][i])).sum::<f64>()
    };

    // ---------- tree ----------
    if !inp.nodes.len().is_multiple_of(4) || inp.nodes.is_empty() {
        return err("nodes must hold four integers per node".into());
    }
    let nn = inp.nodes.len() / 4;
    if inp.pay.len() != 6 * nn {
        return err(format!("pay: {} values for {} nodes (want 6 each)", inp.pay.len(), nn));
    }
    let mut raw = Vec::with_capacity(nn);
    for x in 0..nn {
        let f = &inp.nodes[4 * x..4 * x + 4];
        let (kind, player, ks, kc) = (f[0], f[1], f[2], f[3]);
        if !(0..=3).contains(&kind) || !(0..=1).contains(&player) || ks < 0 || kc < 0 || (ks + kc) as usize > inp.kids.len() {
            return err(format!("node {}: bad fields {:?}", x, f));
        }
        let mut kids = Vec::with_capacity(kc as usize);
        for j in 0..kc as usize {
            let c = inp.kids[ks as usize + j];
            if c <= 0 || c as usize >= nn {
                return err(format!("node {}: child {} out of range", x, c));
            }
            kids.push(c as usize);
        }
        let kind = kind as u8;
        match kind {
            DECISION if kids.is_empty() => return err(format!("decision node {} has no children", x)),
            DECISION if kids.len() > crate::kernels::MAX_K => {
                return err(format!("decision node {} has {} children (at most {})", x, kids.len(), crate::kernels::MAX_K))
            }
            FOLD | SHOWDOWN if !kids.is_empty() => return err(format!("terminal node {} has children", x)),
            CHANCE if kids.len() != 1 => return err(format!("chance node {} must have exactly one child", x)),
            SHOWDOWN if !river => {}
            _ => {}
        }
        for v in &inp.pay[6 * x..6 * x + 6] {
            if !v.is_finite() {
                return err(format!("node {}: payoff {} is not finite", x, v));
            }
        }
        raw.push(Raw { kind, player: player as u8, kids });
    }
    if raw[0].kind != DECISION {
        return err("the root must be a decision node".into());
    }

    // regions in preorder: region 0 from the root, one per chance node from its child
    let mut regions: Vec<Region> = Vec::new();
    let mut chances: Vec<Chance> = Vec::new();
    let mut visited = vec![false; nn];
    let mut max_k = 1;
    // (region index, root input id); chance children are queued as they are met
    let mut todo: Vec<(usize, usize)> = vec![(0, 0)];
    regions.push(Region { nodes: Vec::new(), size: 0, ndec: 0 });
    let mut q = 0;
    while q < todo.len() {
        let (r, root) = todo[q];
        q += 1;
        // iterative preorder; each entry: (input id, parent local index, slot in parent's kids)
        let mut stack: Vec<(usize, usize, usize)> = vec![(root, usize::MAX, 0)];
        while let Some((x, parent, slot)) = stack.pop() {
            if visited[x] {
                return err(format!("node {} is reached twice", x));
            }
            visited[x] = true;
            let rw = &raw[x];
            let local = regions[r].nodes.len();
            if parent != usize::MAX {
                regions[r].nodes[parent].kids[slot] = local as u32;
            }
            let mut node = Node {
                kind: rw.kind,
                player: rw.player,
                kids: Vec::new(),
                pay: [0.0; 6],
                off: 0,
                di: 0,
                chance: 0,
                id: x,
            };
            node.pay.copy_from_slice(&inp.pay[6 * x..6 * x + 6]);
            match rw.kind {
                DECISION => {
                    node.kids = vec![u32::MAX; rw.kids.len()];
                    max_k = max_k.max(rw.kids.len());
                }
                SHOWDOWN if !river && r == 0 => return err(format!("showdown {} on the turn: the river must be dealt (chance node)", x)),
                CHANCE => {
                    if river {
                        return err(format!("chance node {} on a five-card board", x));
                    }
                    if r != 0 {
                        return err(format!("chance node {} inside a dealt subtree: chance nodes may not nest", x));
                    }
                    node.chance = chances.len();
                    let reg = regions.len();
                    chances.push(Chance { region: reg });
                    regions.push(Region { nodes: Vec::new(), size: 0, ndec: 0 });
                    todo.push((reg, rw.kids[0]));
                }
                _ => {}
            }
            regions[r].nodes.push(node);
            if rw.kind == DECISION {
                // push in reverse so the first child is visited first
                for (j, &c) in rw.kids.iter().enumerate().rev() {
                    stack.push((c, local, j));
                }
            }
        }
    }
    if let Some(x) = visited.iter().position(|&v| !v) {
        return err(format!("node {} is not reachable from the root", x));
    }
    for reg in regions.iter_mut() {
        let mut off = 0;
        let mut di = 0;
        for nd in reg.nodes.iter_mut() {
            if nd.kind == DECISION {
                nd.off = off;
                nd.di = di;
                off += nd.k() * n;
                di += 1;
            }
        }
        reg.size = off;
        reg.ndec = di;
    }

    // ---------- deals ----------
    let mk_deal = |card: u8, score: Vec<i32>, mirrors: Vec<Vec<u32>>| -> Deal {
        let mut ord: Vec<u32> = (0..n as u32).filter(|&i| score[i as usize] != i32::MIN).collect();
        ord.sort_by_key(|&i| score[i as usize]);
        let blocked: Vec<u32> = (0..n as u32).filter(|&i| score[i as usize] == i32::MIN).collect();
        let mut groups = Vec::new();
        let mut s = 0;
        while s < ord.len() {
            let mut e = s;
            while e < ord.len() && score[ord[e] as usize] == score[ord[s] as usize] {
                e += 1;
            }
            groups.push((s as u32, e as u32));
            s = e;
        }
        let identity = ord.len() == n && ord.iter().enumerate().all(|(t, &i)| t == i as usize);
        Deal {
            card,
            ca: ord.iter().map(|&i| ca[i as usize]).collect(),
            cb: ord.iter().map(|&i| cb[i as usize]).collect(),
            ord,
            groups,
            blocked,
            identity,
            mirrors,
            score,
        }
    };
    let root_score: Vec<i32> = if river { order.iter().map(|&k| inp.score[k]).collect() } else { (0..n as i32).collect() };
    let root_deal = mk_deal(NO_CARD, root_score, Vec::new());
    let mut deals = Vec::new();
    let mut cards_total = 0;
    if !river {
        for orbit in iso::card_orbits(&board, &group) {
            cards_total += 1 + orbit.members.len();
            let c = orbit.rep;
            let mut seven = [0u8; 7];
            seven[..4].copy_from_slice(&board);
            seven[4] = c;
            let score: Vec<i32> = (0..n)
                .map(|i| {
                    if ca[i] == c || cb[i] == c {
                        i32::MIN
                    } else {
                        seven[5] = ca[i];
                        seven[6] = cb[i];
                        eval(&seven)
                    }
                })
                .collect();
            let mirrors: Vec<Vec<u32>> = orbit
                .members
                .iter()
                .map(|(_, perm)| (0..n).map(|i| index[iso::pair_key(iso::apply(ca[i], perm), iso::apply(cb[i], perm))]).collect())
                .collect();
            if mirrors.iter().any(|m| m.contains(&u32::MAX)) {
                return err("internal: the hand list is not closed under the suit symmetries".into());
            }
            deals.push(mk_deal(c, score, mirrors));
        }
    }
    let mut instances = Vec::new();
    for ci in 0..chances.len() {
        for d in 0..deals.len() {
            instances.push(Instance { chance: ci, deal: d });
        }
    }

    // ---------- payoffs: constant-sum? ----------
    let mut ksum: Option<f64> = None;
    let mut constant = true;
    let mut check = |s: f64| {
        match ksum {
            None => ksum = Some(s),
            Some(k) => {
                if (s - k).abs() > 1e-9 * k.abs().max(1.0) {
                    constant = false;
                }
            }
        }
    };
    for reg in &regions {
        for nd in &reg.nodes {
            match nd.kind {
                FOLD => check(nd.pay[0] + nd.pay[1]),
                SHOWDOWN => {
                    check(nd.pay[0] + nd.pay[4]);
                    check(nd.pay[1] + nd.pay[3]);
                    check(nd.pay[2] + nd.pay[5]);
                }
                _ => {}
            }
        }
    }
    let constant_sum = if constant { ksum } else { None };

    // ---------- locked strategies ----------
    let lock_player = match inp.lock_player {
        -1 => None,
        0 | 1 => Some(inp.lock_player as usize),
        x => return err(format!("lock player {} (want -1, 0 or 1)", x)),
    };
    let mut lock = Vec::new();
    let mut lock_off = vec![usize::MAX; regions[0].ndec];
    if let Some(lp) = lock_player {
        if !chances.is_empty() {
            return err("locked strategies are supported on river games only".into());
        }
        // locked nodes in increasing input id
        let mut locked: Vec<&Node> = regions[0].nodes.iter().filter(|nd| nd.kind == DECISION && nd.player as usize == lp).collect();
        locked.sort_by_key(|nd| nd.id);
        let want: usize = locked.iter().map(|nd| nd.k() * n_js).sum();
        if inp.lock.len() != want {
            return err(format!("lock: {} values, want {}", inp.lock.len(), want));
        }
        let mut src = 0;
        for nd in locked {
            let k = nd.k();
            lock_off[nd.di] = lock.len();
            let base = lock.len();
            lock.resize(base + k * n, 0.0);
            for a in 0..k {
                for kj in 0..n_js {
                    lock[base + a * n + js_to_int[kj] as usize] = inp.lock[src + a * n_js + kj] as f32;
                }
            }
            src += k * n_js;
        }
    } else if !inp.lock.is_empty() {
        return err("lock values given without a locked player".into());
    }

    Ok(Game {
        n,
        n_js,
        ca,
        cb,
        w,
        w64,
        js_to_int,
        divisor: if river { 1.0 } else { (52 - board.len() - 4) as f64 },
        board,
        regions,
        chances,
        root_deal,
        deals,
        instances,
        sum_pairs,
        constant_sum,
        lock_player,
        lock,
        lock_off,
        group_size: group.len(),
        cards_total,
        max_k,
        index,
    })
}
