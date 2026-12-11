//! The game tree. One opener against the seats behind it, two players at a time (ADR-002: no three-way pots):
//! the opener folds, opens (or, from the small blind, limps); each seat behind in turn folds, calls or 3-bets; the first
//! seat that calls or 3-bets plays the opener heads-up and everyone after it folds. Heads-up (n = 2) is the same tree
//! with the big blind as the only seat behind. Preflop raise sizes are the app's own buttons (public/js/evaluate.js
//! heroOptions, ADR-008). Below every flop an abstracted postflop tree: the out-of-position seat acts first, a few bet
//! sizes, a raise, the all-in.
//! Amounts are in big blinds; `contrib` = chips each of the two players has put in (antes included), `dead` = chips
//! folded seats left in the pot.
use crate::buckets::BucketCfg;

pub const MAXA: usize = 5;

#[derive(Clone, Debug, PartialEq)]
pub enum Kind { Decision, Fold { winner: u8 }, Showdown, AllinPre, Deal, Walk }

#[derive(Clone, Debug)]
pub struct Export { pub pos: String, pub sit: String, pub sz: Option<f64>, pub jam: bool }

/// the two players of a pot, which of them is out of position after the flop, the folded seats' dead chips (and the
/// big-blind ante), and the most either can put in (the effective stack, in contrib units)
#[derive(Clone, Copy, Debug)]
pub struct Sub { pub pair: [u8; 2], pub oop_player: u8, pub dead_pot: f64, pub contrib0: [f64; 2], pub cap: f64 }

#[derive(Clone, Debug)]
pub struct Node {
    pub kind: Kind,
    /// the seat to act (Decision)
    pub player: u8,
    pub street: u8,
    pub sub: Sub,
    /// chips in from sub.pair[0] and sub.pair[1]
    pub contrib: [f64; 2],
    pub children: Vec<usize>,
    pub labels: Vec<String>,
    /// export column of each child: 0 fold, 1 call or check, 2 raise or bet
    pub slots: Vec<u8>,
    /// the child is the next seat's decision after this seat folds (the opener's opponent changes)
    pub switch: Vec<bool>,
    /// infoset offset: in the preflop space (street 0) or the per-flop postflop space
    pub info: usize,
    pub nb: usize,
    /// Deal: the postflop infoset range below it
    pub lo: usize,
    pub hi: usize,
    /// the seats that act or play in this subtree (bit per seat)
    pub seats: u16,
    /// Walk: each seat's result
    pub pay: Vec<f64>,
    pub export: Option<Export>,
}

impl Node {
    pub fn slot(&self, seat: u8) -> usize { if self.sub.pair[0] == seat { 0 } else { 1 } }
    pub fn pot(&self) -> f64 { self.contrib[0] + self.contrib[1] + self.sub.dead_pot }
}

#[derive(Clone, Debug)]
pub struct Config {
    /// table size: 2 (heads-up) or 6
    pub n: usize,
    /// the opener's seat (positions as public/js/game.js POS names them)
    pub opener: usize,
    pub depth: f64,
    /// an ante from every seat (analysis only: the app has no such format)
    pub ante: f64,
    /// the app's big-blind ante (game.js createHand): the big blind alone posts it, dead, out of its own stack
    pub bb_ante: f64,
    /// tournament chart keys (format 'mtt'); chip EV, no rake
    pub mtt: bool,
    pub rake_pct: f64,
    pub rake_cap: f64,
    /// open size (raise-to in bb); None = the app's rule
    pub open: Option<f64>,
    pub three_ip: f64,
    pub three_oop: f64,
    pub four_ip: f64,
    pub four_oop: f64,
    pub iso: f64,
    /// the small blind (heads-up: the button) may limp
    pub limp: bool,
    pub pushfold: bool,
    pub flop_bets: Vec<f64>,
    pub turn_bets: Vec<f64>,
    pub river_bets: Vec<f64>,
    /// postflop raise-to as a multiple of the bet faced (0 = all-in raises only)
    pub raise_mult: f64,
    /// false: no postflop all-ins (with no bet sizes either, postflop is a check-down; for tests)
    pub post_allin: bool,
    pub buckets: BucketCfg,
}

impl Default for Config {
    fn default() -> Self {
        Config { n: 2, opener: 0, depth: 40.0, ante: 0.0, bb_ante: 0.0, mtt: false, rake_pct: 0.0, rake_cap: 0.0, open: None, three_ip: 3.0, three_oop: 4.0, four_ip: 2.2, four_oop: 2.6,
            iso: 4.0, limp: true, pushfold: false, flop_bets: vec![0.33, 0.75], turn_bets: vec![0.75], river_bets: vec![0.75], raise_mult: 3.0,
            post_allin: true, buckets: BucketCfg::default() }
    }
}

/// raise-to rounded to 0.1bb, like the app's r10 on chips (100 a big blind)
pub fn r10(x: f64) -> f64 { (x * 10.0).round() / 10.0 }

pub fn positions(n: usize) -> &'static [&'static str] {
    match n {
        2 => &["BTN", "BB"], 6 => &["UTG", "HJ", "CO", "BTN", "SB", "BB"], 9 => &["UTG", "UTG+1", "MP", "LJ", "HJ", "CO", "BTN", "SB", "BB"],
        _ => panic!("table size {n}: 2, 6 or 9"),
    }
}

impl Config {
    pub fn six(opener: &str, depth: f64) -> Config { Config::ring(6, opener, depth) }
    /// an n-handed table (6 or 9) with `opener` first in
    pub fn ring(n: usize, opener: &str, depth: f64) -> Config {
        let o = positions(n).iter().position(|p| *p == opener).unwrap_or_else(|| panic!("no seat {opener} at {n}-max"));
        assert!(o < n - 1, "the big blind never opens");
        Config { n, opener: o, depth, limp: o == n - 2, ..Config::default() }
    }
    pub fn pos(&self, seat: usize) -> &'static str { positions(self.n)[seat] }
    pub fn sb(&self) -> usize { if self.n == 2 { 0 } else { self.n - 2 } }
    pub fn bb(&self) -> usize { self.n - 1 }
    pub fn blind(&self, seat: usize) -> f64 { if seat == self.bb() { 1.0 } else if seat == self.sb() { 0.5 } else { 0.0 } }
    /// postflop order: lower acts first (small blind, big blind, then the seats in order; heads-up the big blind first)
    pub fn post_order(&self, seat: usize) -> usize { if self.n == 2 { 1 - seat } else if seat >= self.n - 2 { seat - (self.n - 2) } else { seat + 2 } }
    /// the app's opening sizes: 2/2.5/3bb (small blind at 6-max 2.5/3/3.5bb), 2/2.2bb at 25bb or less, 2bb at 12bb or
    /// less; the solver takes the middle (deep) or the larger (short) one
    pub fn open_size(&self) -> f64 {
        if let Some(o) = self.open { return o; }
        if self.depth <= 12.0 { 2.0 } else if self.depth <= 25.0 { 2.2 } else if self.n > 2 && self.opener == self.sb() { 3.0 } else { 2.5 }
    }
    pub fn format(&self) -> String { format!("{}{}", if self.mtt { "mtt" } else { "cash" }, if self.bb_ante > 0.0 { "+ante" } else { "" }) }
    /// chips a seat has in the pot beyond its contrib: the big-blind ante
    pub fn sunk(&self, seat: usize) -> f64 { if seat == self.bb() { self.bb_ante } else { 0.0 } }
    pub fn rake(&self, pot: f64) -> f64 { if self.rake_pct > 0.0 { (pot * self.rake_pct).min(self.rake_cap) } else { 0.0 } }
    pub fn defenders(&self) -> Vec<usize> { (self.opener + 1..self.n).collect() }
}

pub struct Tree { pub nodes: Vec<Node>, pub n_pre: usize, pub n_post: usize, pub cfg: Config }

type Act<'t> = (String, u8, bool, Box<dyn FnOnce(&mut Tree) -> usize + 't>);

impl Tree {
    fn push(&mut self, n: Node) -> usize { self.nodes.push(n); self.nodes.len() - 1 }
    fn blank(kind: Kind, street: u8, sub: Sub, contrib: [f64; 2]) -> Node {
        Node { kind, player: 0, street, sub, contrib, children: vec![], labels: vec![], slots: vec![], switch: vec![], info: 0, nb: 0, lo: 0, hi: 0, seats: 0, pay: vec![], export: None }
    }
    fn term(&mut self, kind: Kind, street: u8, sub: Sub, contrib: [f64; 2]) -> usize { self.push(Tree::blank(kind, street, sub, contrib)) }
    fn decision(&mut self, player: u8, street: u8, sub: Sub, contrib: [f64; 2], export: Option<Export>, acts: Vec<Act<'_>>) -> usize {
        assert!(acts.len() <= MAXA);
        let nb = if street == 0 { crate::cards::NCL } else { self.cfg.buckets.n(street) };
        let mut n = Tree::blank(Kind::Decision, street, sub, contrib);
        n.player = player; n.nb = nb; n.export = export;
        if street == 0 { n.info = self.n_pre; self.n_pre += nb * acts.len(); } else { n.info = self.n_post; self.n_post += nb * acts.len(); }
        let id = self.push(n);
        for (lbl, slot, sw, f) in acts {
            let c = f(self);
            let n = &mut self.nodes[id];
            n.children.push(c); n.labels.push(lbl); n.slots.push(slot); n.switch.push(sw);
        }
        id
    }

    pub fn build(cfg: Config) -> Tree {
        assert!(cfg.opener < cfg.n - 1, "the opener needs a seat behind it");
        let mut t = Tree { nodes: vec![], n_pre: 0, n_post: 0, cfg };
        t.preflop();
        t.masks(0);
        t
    }

    fn masks(&mut self, id: usize) -> u16 {
        let n = &self.nodes[id];
        let mut m: u16 = match n.kind {
            Kind::Decision => (1 << n.player) | (1 << n.sub.pair[0]) | (1 << n.sub.pair[1]),
            Kind::Walk => u16::MAX,
            _ => (1 << n.sub.pair[0]) | (1 << n.sub.pair[1]),
        };
        for c in n.children.clone() { m |= self.masks(c); }
        self.nodes[id].seats = m;
        m
    }

    /// the most a seat can raise to (live chips) before any pair is known: its stack less its antes
    fn cap(&self) -> f64 { self.cfg.depth - self.cfg.ante }
    fn lcap(&self, sub: &Sub) -> f64 { sub.cap - self.cfg.ante }
    /// a raise-to that leaves less than a quarter of the stack behind is the all-in
    fn sized(&self, to: f64) -> (f64, bool) { self.sized_in(self.cap(), to) }
    fn sized_in(&self, cap: f64, to: f64) -> (f64, bool) {
        let to = r10(to);
        if to >= cap - 1e-9 || cap - to < 0.25 * cap { (cap, true) } else { (to, false) }
    }
    fn sub(&self, o: usize, d: usize) -> Sub {
        let c = &self.cfg;
        let dead: f64 = (0..c.n).filter(|&s| s != o && s != d).map(|s| c.blind(s) + c.ante).sum::<f64>() + c.bb_ante;
        let oop = if c.post_order(o) < c.post_order(d) { 0 } else { 1 };
        let cap = c.depth - c.sunk(o).max(c.sunk(d));
        Sub { pair: [o as u8, d as u8], oop_player: oop, dead_pot: dead, contrib0: [c.blind(o) + c.ante, c.blind(d) + c.ante], cap }
    }
    fn c0(&self, live: [f64; 2]) -> [f64; 2] { [live[0] + self.cfg.ante, live[1] + self.cfg.ante] }

    fn preflop(&mut self) {
        let cfg = self.cfg.clone();
        let o = cfg.opener;
        let defs = cfg.defenders();
        let (open, o_jam) = if cfg.pushfold { (self.cap(), true) } else { self.sized(cfg.open_size()) };
        let sub = self.sub(o, defs[0]);
        let live = [cfg.blind(o), cfg.blind(defs[0])];
        let ex = |pos: &str, sit: String, to: Option<(f64, bool)>| Some(Export { pos: pos.to_string(), sit, sz: to.and_then(|x| if x.1 { None } else { Some(x.0) }), jam: to.map(|x| x.1).unwrap_or(false) });
        let root_ex = ex(cfg.pos(o), "rfi".into(), Some((open, o_jam)));
        // the opener folds: the small blind gives the big blind the pot; any other seat's fold ends this tree (the
        // blinds go back: the hand that follows is not this tree's)
        let mut pay = vec![0.0; cfg.n];
        if o == cfg.sb() { for s in 0..cfg.n { pay[s] = -(cfg.blind(s) + cfg.ante); } pay[cfg.bb()] = (0..cfg.n).filter(|&s| s != cfg.bb()).map(|s| cfg.blind(s) + cfg.ante).sum(); }
        let mut acts: Vec<Act> = vec![];
        let c0 = self.c0(live);
        acts.push(("fold".into(), 0, false, Box::new(move |t: &mut Tree| { let mut n = Tree::blank(Kind::Walk, 0, sub, c0); n.pay = pay; t.push(n) })));
        if cfg.limp && !cfg.pushfold && o == cfg.sb() {
            acts.push(("limp".into(), 1, false, Box::new(move |t: &mut Tree| t.vs_limp(o, cfg.bb()))));
        }
        acts.push((format!("raise {open}"), 2, false, Box::new(move |t: &mut Tree| t.defend(0, open, o_jam))));
        self.decision(o as u8, 0, sub, c0, root_ex, acts);
    }

    /// the k-th seat behind the opener faces the open: fold (to the next seat, or the opener wins), call, or 3-bet
    fn defend(&mut self, k: usize, open0: f64, o_jam0: bool) -> usize {
        let cfg = self.cfg.clone();
        let (o, defs) = (cfg.opener, cfg.defenders());
        let d = defs[k];
        let sub = self.sub(o, d);
        let cap = self.lcap(&sub);
        // against a shorter defender (the big blind after its ante) the open counts up to the effective stack
        let (open, o_jam) = if open0 >= cap - 1e-9 { (cap, true) } else { (open0, o_jam0) };
        let live = [open, cfg.blind(d)];
        let d_ip = cfg.post_order(d) > cfg.post_order(o);
        let (tb, t_jam) = self.sized_in(cap, open * if d_ip { cfg.three_ip } else { cfg.three_oop });
        let (fb, f_jam) = self.sized_in(cap, tb * if d_ip { cfg.four_oop } else { cfg.four_ip });
        let (op, dp) = (cfg.pos(o).to_string(), cfg.pos(d).to_string());
        let mk = |pos: &str, sit: String, to: Option<(f64, bool)>| Some(Export { pos: pos.to_string(), sit, sz: to.and_then(|x| if x.1 { None } else { Some(x.0) }), jam: to.map(|x| x.1).unwrap_or(false) });
        let d_ex = mk(&dp, format!("{}@{op}", if o_jam { "vsJam" } else { "vsOpen" }), if o_jam { None } else { Some((tb, t_jam)) });
        let v3 = mk(&op, format!("vs3bet@{dp}"), if t_jam { None } else { Some((fb, f_jam)) });
        let v4 = mk(&dp, format!("vs4bet@{op}"), if f_jam { None } else { Some((cap, true)) });
        let last = k + 1 == defs.len();
        let mut acts: Vec<Act> = vec![];
        let c0 = self.c0(live);
        if last {
            acts.push(("fold".into(), 0, false, Box::new(move |t: &mut Tree| t.term(Kind::Fold { winner: o as u8 }, 0, sub, c0))));
        } else {
            acts.push(("fold".into(), 0, true, Box::new(move |t: &mut Tree| t.defend(k + 1, open0, o_jam0))));
        }
        let called = [open, open];
        acts.push(("call".into(), 1, false, Box::new(move |t: &mut Tree| if o_jam { t.term(Kind::AllinPre, 0, sub, t.c0(called)) } else { t.deal(sub, t.c0(called)) })));
        if !o_jam {
            acts.push((if t_jam { "all-in".into() } else { format!("raise {tb}") }, 2, false,
                Box::new(move |t: &mut Tree| t.facing(sub, 0, [open, tb], t_jam, v3, vec![(fb, f_jam, v4)]))));
        }
        self.decision(d as u8, 0, sub, c0, d_ex, acts)
    }

    /// the big blind after the small blind's limp: check (to the flop) or raise to iso; the limper then folds, calls or
    /// shoves
    fn vs_limp(&mut self, o: usize, d: usize) -> usize {
        let sub = self.sub(o, d);
        let live = [1.0, 1.0];
        let cap = self.lcap(&sub);
        let (iso, iso_jam) = self.sized_in(cap, self.cfg.iso);
        let acts: Vec<Act> = vec![
            ("check".into(), 1, false, Box::new(move |t: &mut Tree| t.deal(sub, t.c0(live)))),
            (format!("raise {iso}"), 2, false, Box::new(move |t: &mut Tree| t.facing(sub, 0, [1.0, iso], iso_jam, None, vec![(cap, true, None)]))),
        ];
        self.decision(d as u8, 0, sub, self.c0(live), None, acts)
    }

    /// pair slot `p` faces a raise to live[1 - p]; `more` lists the next raise sizes (raise-to, all-in, export there)
    fn facing(&mut self, sub: Sub, p: usize, live: [f64; 2], jam: bool, export: Option<Export>, mut more: Vec<(f64, bool, Option<Export>)>) -> usize {
        let to = live[1 - p];
        let mut called = live; called[p] = to;
        let mut acts: Vec<Act> = vec![];
        let folded = self.c0(live);
        acts.push(("fold".into(), 0, false, Box::new(move |t: &mut Tree| t.term(Kind::Fold { winner: sub.pair[1 - p] }, 0, sub, folded))));
        acts.push(("call".into(), 1, false, Box::new(move |t: &mut Tree| if jam { t.term(Kind::AllinPre, 0, sub, t.c0(called)) } else { t.deal(sub, t.c0(called)) })));
        if !jam {
            let cap = self.lcap(&sub);
            let (nto, njam, nex) = if more.is_empty() { (cap, true, None) } else { more.remove(0) };
            let (nto, njam) = if nto <= to + 1e-9 { (cap, true) } else { (nto, njam) };
            let mut nlive = live; nlive[p] = nto;
            let rest = more;
            acts.push((if njam { "all-in".into() } else { format!("raise {nto}") }, 2, false,
                Box::new(move |t: &mut Tree| t.facing(sub, 1 - p, nlive, njam, nex, rest))));
        }
        self.decision(sub.pair[p], 0, sub, self.c0(live), export, acts)
    }

    fn deal(&mut self, sub: Sub, contrib: [f64; 2]) -> usize {
        let id = self.push(Tree::blank(Kind::Deal, 0, sub, contrib));
        let lo = self.n_post;
        let c = self.street(sub, 1, contrib[0]);
        let hi = self.n_post;
        let n = &mut self.nodes[id];
        n.children.push(c); n.labels.push("flop".into()); n.slots.push(1); n.switch.push(false); n.lo = lo; n.hi = hi;
        id
    }

    /// a new street with `c` in from each player: showdown after the river or when someone is all-in
    fn street(&mut self, sub: Sub, street: u8, c: f64) -> usize {
        if street > 3 || c >= sub.cap - 1e-9 { return self.term(Kind::Showdown, street.min(3), sub, [c, c]); }
        self.open_node(sub, street, sub.oop_player as usize, c, false)
    }

    fn bets(&self, sub: Sub, street: u8, c: f64) -> Vec<(f64, bool)> {
        let pot = 2.0 * c + sub.dead_pot;
        let cap = sub.cap;
        let fr = match street { 1 => &self.cfg.flop_bets, 2 => &self.cfg.turn_bets, _ => &self.cfg.river_bets };
        let mut out: Vec<(f64, bool)> = vec![];
        for &f in fr {
            let to = c + f * pot;
            if to >= cap - 1e-9 || cap - to < 0.2 * pot { continue; }
            if out.iter().any(|x| (x.0 - to).abs() < 1e-9) { continue; }
            out.push((to, false));
        }
        if self.cfg.post_allin { out.push((cap, true)); }
        out
    }

    /// pair slot `p` to act with no bet in front; `checked` = the other player checked this street already
    fn open_node(&mut self, sub: Sub, street: u8, p: usize, c: f64, checked: bool) -> usize {
        let mut acts: Vec<Act> = vec![];
        acts.push(("check".into(), 1, false, Box::new(move |t: &mut Tree| if checked { t.street(sub, street + 1, c) } else { t.open_node(sub, street, 1 - p, c, true) })));
        for (to, jam) in self.bets(sub, street, c) {
            let lbl = if jam { "all-in".to_string() } else { format!("bet {:.0}%", 100.0 * (to - c) / (2.0 * c + sub.dead_pot)) };
            acts.push((lbl, 2, false, Box::new(move |t: &mut Tree| t.facing_post(sub, street, 1 - p, [c, c], to, 0))));
        }
        self.decision(sub.pair[p], street, sub, [c, c], None, acts)
    }

    /// pair slot `p` faces a bet to `to` after the flop; `raises` made this street already. Facing a bet: fold, call,
    /// a raise to `raise_mult` times the bet (when it leaves real chips behind) and the all-in; facing a raise: fold,
    /// call or the all-in; facing the all-in: fold or call.
    fn facing_post(&mut self, sub: Sub, street: u8, p: usize, contrib: [f64; 2], to: f64, raises: u8) -> usize {
        let cap = sub.cap;
        let mut c = contrib; c[1 - p] = to;
        let mut acts: Vec<Act> = vec![];
        let cf = c;
        acts.push(("fold".into(), 0, false, Box::new(move |t: &mut Tree| t.term(Kind::Fold { winner: sub.pair[1 - p] }, street, sub, cf))));
        acts.push(("call".into(), 1, false, Box::new(move |t: &mut Tree| if to >= cap - 1e-9 { t.term(Kind::Showdown, street, sub, [to, to]) } else { t.street(sub, street + 1, to) })));
        if to < cap - 1e-9 {
            if raises == 0 && self.cfg.raise_mult > 0.0 {
                let mine = cf[p];
                let rto = to + (self.cfg.raise_mult - 1.0) * (to - mine);
                if rto < cap - 1e-9 && cap - rto >= 0.25 * (2.0 * rto + sub.dead_pot) {
                    acts.push((format!("raise {:.1}", rto), 2, false, Box::new(move |t: &mut Tree| t.facing_post(sub, street, 1 - p, cf, rto, 1))));
                }
            }
            if self.cfg.post_allin { acts.push(("all-in".into(), 2, false, Box::new(move |t: &mut Tree| t.facing_post(sub, street, 1 - p, cf, cap, 2)))); }
        }
        self.decision(sub.pair[p], street, sub, c, None, acts)
    }

    pub fn exported(&self) -> Vec<usize> { (0..self.nodes.len()).filter(|&i| self.nodes[i].export.is_some()).collect() }
    pub fn seats_in_play(&self) -> Vec<u8> { let m = self.nodes.iter().filter(|n| n.kind == Kind::Decision).fold(0u16, |m, n| m | (1 << n.player)); (0..self.cfg.n as u8).filter(|s| m & (1 << s) != 0).collect() }
}
