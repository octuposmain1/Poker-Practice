//! The game tree: an exact heads-up preflop tree (button = small blind, player 0; big blind, player 1) whose raise sizes
//! follow the app's preflop buttons in public/js/evaluate.js heroOptions (ADR-008), and below each flop an abstracted
//! postflop tree (the big blind acts first; a few bet sizes plus the all-in on every street).
//! Amounts are in big blinds. contrib = chips each player has put in, antes included.
use crate::buckets::BucketCfg;

#[derive(Clone, Debug, PartialEq)]
pub enum Kind { Decision, Fold { winner: u8 }, Showdown, AllinPre, Deal }

#[derive(Clone, Debug)]
pub struct Export { pub pos: &'static str, pub sit: String, pub sz: Option<f64>, pub jam: bool }

#[derive(Clone, Debug)]
pub struct Node {
    pub kind: Kind,
    pub player: u8,
    pub street: u8,
    pub contrib: [f64; 2],
    pub children: Vec<usize>,
    pub labels: Vec<String>,
    /// export column of each child: 0 fold, 1 call or check, 2 raise or bet
    pub slots: Vec<u8>,
    pub info: usize,
    pub nb: usize,
    /// Deal: the infoset range of the postflop subtree below it
    pub lo: usize,
    pub hi: usize,
    pub export: Option<Export>,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub depth: f64,
    pub ante: f64,
    pub rake_pct: f64,
    pub rake_cap: f64,
    /// open size (raise-to in bb); None = the app's rule
    pub open: Option<f64>,
    pub three_mult: f64,
    pub four_mult: f64,
    pub iso: f64,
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
        Config { depth: 40.0, ante: 0.0, rake_pct: 0.0, rake_cap: 0.0, open: None, three_mult: 4.0, four_mult: 2.2, iso: 4.0, pushfold: false,
            flop_bets: vec![0.33, 0.75], turn_bets: vec![0.75], river_bets: vec![0.75], raise_mult: 3.0, post_allin: true, buckets: BucketCfg::default() }
    }
}

/// raise-to rounded to 0.1bb, like the app's r10 on chips (100 a big blind)
pub fn r10(x: f64) -> f64 { (x * 10.0).round() / 10.0 }

impl Config {
    /// the app's opening sizes for the button heads-up: 2/2.5/3bb, 2/2.2bb at 25bb or less, 2bb at 12bb or less;
    /// the solver takes the middle (deep) or the larger (short) one
    pub fn open_size(&self) -> f64 {
        if let Some(o) = self.open { return o; }
        if self.depth <= 12.0 { 2.0 } else if self.depth <= 25.0 { 2.2 } else { 2.5 }
    }
    pub fn format(&self) -> &'static str { if self.ante > 0.0 { "cash+ante" } else { "cash" } }
    pub fn rake(&self, pot: f64) -> f64 { if self.rake_pct > 0.0 { (pot * self.rake_pct).min(self.rake_cap) } else { 0.0 } }
}

pub struct Tree { pub nodes: Vec<Node>, pub n_info: usize, pub cfg: Config }

impl Tree {
    fn push(&mut self, n: Node) -> usize { self.nodes.push(n); self.nodes.len() - 1 }
    fn term(&mut self, kind: Kind, street: u8, contrib: [f64; 2]) -> usize {
        self.push(Node { kind, player: 0, street, contrib, children: vec![], labels: vec![], slots: vec![], info: 0, nb: 0, lo: 0, hi: 0, export: None })
    }
    /// a decision node; children are built by `kids` after its infoset block is reserved, so a subtree's infosets are
    /// contiguous (a Deal node's postflop block is one range)
    fn decision(&mut self, player: u8, street: u8, contrib: [f64; 2], export: Option<Export>, acts: Vec<(String, u8, Box<dyn FnOnce(&mut Tree) -> usize + '_>)>) -> usize {
        let nb = if street == 0 { crate::cards::NCL } else { self.cfg.buckets.n(street) };
        let id = self.push(Node { kind: Kind::Decision, player, street, contrib, children: vec![], labels: vec![], slots: vec![], info: self.n_info, nb, lo: 0, hi: 0, export });
        self.n_info += nb * acts.len();
        for (lbl, slot, f) in acts {
            let c = f(self);
            let n = &mut self.nodes[id];
            n.children.push(c); n.labels.push(lbl); n.slots.push(slot);
        }
        id
    }

    pub fn build(cfg: Config) -> Tree {
        let mut t = Tree { nodes: vec![], n_info: 0, cfg };
        t.preflop();
        t
    }

    fn cap(&self) -> f64 { self.cfg.depth }
    fn c0(&self, live: [f64; 2]) -> [f64; 2] { [live[0] + self.cfg.ante, live[1] + self.cfg.ante] }
    /// a raise-to that leaves less than a quarter of the stack behind is the all-in
    fn sized(&self, to: f64) -> (f64, bool) {
        let cap = self.cap() - self.cfg.ante;
        let to = r10(to);
        if to >= cap - 1e-9 || cap - to < 0.25 * cap { (cap, true) } else { (to, false) }
    }

    fn preflop(&mut self) {
        let cap = self.cap() - self.cfg.ante;
        let pushfold = self.cfg.pushfold;
        let (o, o_jam) = if pushfold { (cap, true) } else { self.sized(self.cfg.open_size()) };
        let (tb, t_jam) = self.sized(o * self.cfg.three_mult);
        let (fb, f_jam) = self.sized(tb * self.cfg.four_mult);
        let bb_sit = if o_jam { "vsJam@BTN".to_string() } else { "vsOpen@BTN".to_string() };
        let ex = |pos: &'static str, sit: &str, to: Option<(f64, bool)>| Some(Export { pos, sit: sit.to_string(), sz: to.and_then(|x| if x.1 { None } else { Some(x.0) }), jam: to.map(|x| x.1).unwrap_or(false) });
        let root_ex = ex("BTN", "rfi", Some((o, o_jam)));
        let bb_ex = ex("BB", &bb_sit, if o_jam { None } else { Some((tb, t_jam)) });
        let v3_ex = ex("BTN", "vs3bet@BB", if t_jam { None } else { Some((fb, f_jam)) });
        let v4_ex = ex("BB", "vs4bet@BTN", if f_jam { None } else { Some((cap, true)) });
        let blinds = [0.5, 1.0];
        let mut acts: Vec<(String, u8, Box<dyn FnOnce(&mut Tree) -> usize>)> = vec![];
        acts.push(("fold".into(), 0, Box::new(move |t: &mut Tree| t.term(Kind::Fold { winner: 1 }, 0, t.c0(blinds)))));
        if !pushfold {
            acts.push(("limp".into(), 1, Box::new(move |t: &mut Tree| t.vs_limp())));
        }
        acts.push((format!("raise {o}"), 2, Box::new(move |t: &mut Tree| t.facing(1, [o, 1.0], o_jam, bb_ex, vec![(tb, t_jam, v3_ex), (fb, f_jam, v4_ex)]))));
        self.decision(0, 0, self.c0(blinds), root_ex, acts);
        let _ = cap;
    }

    /// the big blind after a limp: check (to the flop) or raise to iso; the button then folds, calls or shoves
    fn vs_limp(&mut self) -> usize {
        let live = [1.0, 1.0];
        let (iso, iso_jam) = self.sized(self.cfg.iso);
        let cap = self.cap() - self.cfg.ante;
        let acts: Vec<(String, u8, Box<dyn FnOnce(&mut Tree) -> usize>)> = vec![
            ("check".into(), 1, Box::new(move |t: &mut Tree| t.deal(t.c0(live)))),
            (format!("raise {iso}"), 2, Box::new(move |t: &mut Tree| t.facing(0, [1.0, iso], iso_jam, None, vec![(cap, true, None)]))),
        ];
        self.decision(1, 0, self.c0(live), None, acts)
    }

    /// `p` faces a raise to live[1 - p]; `more` lists the next raise sizes (raise-to, all-in, export at that node)
    fn facing(&mut self, p: u8, live: [f64; 2], jam: bool, export: Option<Export>, mut more: Vec<(f64, bool, Option<Export>)>) -> usize {
        let to = live[1 - p as usize];
        let mut called = live; called[p as usize] = to;
        let mut acts: Vec<(String, u8, Box<dyn FnOnce(&mut Tree) -> usize>)> = vec![];
        let folded = live;
        acts.push(("fold".into(), 0, Box::new(move |t: &mut Tree| t.term(Kind::Fold { winner: 1 - p }, 0, t.c0(folded)))));
        acts.push(("call".into(), 1, Box::new(move |t: &mut Tree| if jam { t.term(Kind::AllinPre, 0, t.c0(called)) } else { t.deal(t.c0(called)) })));
        if !jam {
            let cap = self.cap() - self.cfg.ante;
            let (nto, njam, nex) = if more.is_empty() { (cap, true, None) } else { more.remove(0) };
            let (nto, njam) = if nto <= to + 1e-9 { (cap, true) } else { (nto, njam) };
            let mut nlive = live; nlive[p as usize] = nto;
            let rest = more;
            acts.push((if njam { "all-in".into() } else { format!("raise {nto}") }, 2,
                Box::new(move |t: &mut Tree| t.facing(1 - p, nlive, njam, nex, rest))));
        }
        self.decision(p, 0, self.c0(live), export, acts)
    }

    fn deal(&mut self, contrib: [f64; 2]) -> usize {
        let id = self.push(Node { kind: Kind::Deal, player: 0, street: 0, contrib, children: vec![], labels: vec![], slots: vec![], info: 0, nb: 0, lo: 0, hi: 0, export: None });
        let lo = self.n_info;
        let c = self.street(1, contrib[0]);
        let hi = self.n_info;
        let n = &mut self.nodes[id];
        n.children.push(c); n.lo = lo; n.hi = hi;
        id
    }

    /// a new street with `c` in from each player: showdown after the river or when someone is all-in
    fn street(&mut self, street: u8, c: f64) -> usize {
        if street > 3 || c >= self.cap() - 1e-9 { return self.term(Kind::Showdown, street.min(3), [c, c]); }
        self.open_node(street, 1, c, false)
    }

    fn bets(&self, street: u8, c: f64) -> Vec<(f64, bool)> {
        let pot = 2.0 * c;
        let cap = self.cap();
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

    /// `p` to act with no bet in front; `checked` = the other player checked this street already
    fn open_node(&mut self, street: u8, p: u8, c: f64, checked: bool) -> usize {
        let mut acts: Vec<(String, u8, Box<dyn FnOnce(&mut Tree) -> usize>)> = vec![];
        acts.push(("check".into(), 1, Box::new(move |t: &mut Tree| if checked { t.street(street + 1, c) } else { t.open_node(street, 1 - p, c, true) })));
        for (to, jam) in self.bets(street, c) {
            let lbl = if jam { "all-in".to_string() } else { format!("bet {:.0}%", 100.0 * (to - c) / (2.0 * c)) };
            acts.push((lbl, 2, Box::new(move |t: &mut Tree| t.facing_post(street, 1 - p, [c, c], to, 0))));
        }
        self.decision(p, street, [c, c], None, acts)
    }

    /// `p` faces a bet to `to` on a postflop street; `raises` already made this street (0 = facing a bet). Facing a
    /// bet: fold, call, a raise to `raise_mult` times the bet (when it leaves real chips behind) and the all-in; facing a
    /// raise: fold, call or the all-in; facing the all-in: fold or call.
    fn facing_post(&mut self, street: u8, p: u8, contrib: [f64; 2], to: f64, raises: u8) -> usize {
        let cap = self.cap();
        let mut c = contrib; c[1 - p as usize] = to;
        let mut acts: Vec<(String, u8, Box<dyn FnOnce(&mut Tree) -> usize>)> = vec![];
        let cf = c;
        acts.push(("fold".into(), 0, Box::new(move |t: &mut Tree| t.term(Kind::Fold { winner: 1 - p }, street, cf))));
        acts.push(("call".into(), 1, Box::new(move |t: &mut Tree| if to >= cap - 1e-9 { t.term(Kind::Showdown, street, [to, to]) } else { t.street(street + 1, to) })));
        if to < cap - 1e-9 {
            if raises == 0 && self.cfg.raise_mult > 0.0 {
                let mine = cf[p as usize];
                let rto = to + self.cfg.raise_mult * (to - mine) - (to - mine);
                let pot_after = 2.0 * rto;
                if rto < cap - 1e-9 && cap - rto >= 0.25 * pot_after {
                    acts.push((format!("raise {:.1}", rto), 2, Box::new(move |t: &mut Tree| t.facing_post(street, 1 - p, cf, rto, 1))));
                }
            }
            if self.cfg.post_allin { acts.push(("all-in".into(), 2, Box::new(move |t: &mut Tree| t.facing_post(street, 1 - p, cf, cap, 2)))); }
        }
        self.decision(p, street, c, None, acts)
    }

    pub fn exported(&self) -> Vec<usize> { (0..self.nodes.len()).filter(|&i| self.nodes[i].export.is_some()).collect() }
}
