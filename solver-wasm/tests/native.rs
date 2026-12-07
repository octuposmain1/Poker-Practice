//! Native checks of the solver core (the wasm SIMD path is checked against the JavaScript solvers by
//! tests/t_wasm.js in the project root).

use solver_wasm::game::{self, Input};
use solver_wasm::solver::Solver;

/// A flat tree under construction: nodes [kind, player, first kid, kid count], kids, payoffs.
#[derive(Default)]
struct Tree {
    nodes: Vec<[i32; 4]>,
    kids: Vec<i32>,
    pay: Vec<[f64; 6]>,
}

impl Tree {
    fn add(&mut self, kind: i32, player: i32, pay: [f64; 6]) -> usize {
        self.nodes.push([kind, player, 0, 0]);
        self.pay.push(pay);
        self.nodes.len() - 1
    }
    fn set_kids(&mut self, x: usize, kids: &[usize]) {
        self.nodes[x][2] = self.kids.len() as i32;
        self.nodes[x][3] = kids.len() as i32;
        self.kids.extend(kids.iter().map(|&k| k as i32));
    }
    fn fold(&mut self, p: usize, p0: f64, c: [f64; 2]) -> usize {
        // chip EV relative to the start: the folder loses what it put in, the other wins the pot and the folder's chips
        let pay = if p == 0 { [-c[0], p0 + c[0], 0., 0., 0., 0.] } else { [p0 + c[1], -c[1], 0., 0., 0., 0.] };
        self.add(1, p as i32, pay)
    }
    fn showdown(&mut self, p0: f64, s: f64) -> usize {
        self.add(2, 0, [p0 + s, -s, p0 / 2., p0 + s, -s, p0 / 2.])
    }
    fn flat(&self) -> (Vec<i32>, Vec<i32>, Vec<f64>) {
        (self.nodes.iter().flatten().copied().collect(), self.kids.clone(), self.pay.iter().flatten().copied().collect())
    }
}

/// One street: OOP checks or bets `bet`, IP checks or bets `bet` after a check, a bet is folded or called.
/// `next(tree, contributions)` builds what follows a check-check or a call (a showdown or the next street).
fn street(t: &mut Tree, p0: f64, c: [f64; 2], bet: f64, next: &mut dyn FnMut(&mut Tree, [f64; 2]) -> usize) -> usize {
    let root = t.add(0, 0, [0.; 6]);
    let ip = t.add(0, 1, [0.; 6]);
    let xx = next(t, c);
    let ipbet = t.add(0, 0, [0.; 6]);
    let f0 = t.fold(0, p0, c);
    let call0 = next(t, [c[0] + bet, c[1] + bet]);
    t.set_kids(ipbet, &[f0, call0]);
    t.set_kids(ip, &[xx, ipbet]);
    let oopbet = t.add(0, 1, [0.; 6]);
    let f1 = t.fold(1, p0, c);
    let call1 = next(t, [c[0] + bet, c[1] + bet]);
    t.set_kids(oopbet, &[f1, call1]);
    t.set_kids(root, &[ip, oopbet]);
    root
}

fn solve(g: game::Game, compressed: bool, iters: u32) -> (Solver, f64) {
    let mut s = Solver::new(g, compressed);
    for _ in 0..iters {
        s.iterate();
    }
    let e = s.exploitability();
    (s, e)
}

/// OOP holds value (score 3) or air (1), IP bluff-catchers (2); one bet B into P (the analytic game of t_cfr.js §1)
fn clairvoyance(p: f64, b: f64, nv: usize, na: usize, nc: usize) -> game::Game {
    let mut t = Tree::default();
    let mut next = |t: &mut Tree, c: [f64; 2]| t.showdown(p, c[0]);
    street(&mut t, p, [0., 0.], b, &mut next);
    let (nodes, kids, pay) = t.flat();
    let (mut cards, mut score, mut w0, mut w1) = (vec![], vec![], vec![], vec![]);
    let mut card = 0u8;
    let mut add = |s: i32, x0: f64, x1: f64| {
        cards.push(card);
        cards.push(card + 1);
        card += 2;
        score.push(s);
        w0.push(x0);
        w1.push(x1);
    };
    for _ in 0..nv {
        add(3, 1., 0.);
    }
    for _ in 0..na {
        add(1, 1., 0.);
    }
    for _ in 0..nc {
        add(2, 0., 1.);
    }
    let board = [44u8, 45, 46, 47, 48];
    game::build(&Input { nodes: &nodes, kids: &kids, pay: &pay, cards: &cards, score: &score, w0: &w0, w1: &w1, board: &board, iso: false, lock_player: -1, lock: &[] }).unwrap()
}

#[test]
fn clairvoyance_matches_the_analytic_equilibrium() {
    for &(p, b) in &[(100.0, 100.0), (100.0, 200.0), (100.0, 50.0)] {
        let (nv, na, nc) = (3, 7, 5);
        let g = clairvoyance(p, b, nv, na, nc);
        let (mut s, e) = solve(g, false, 4000);
        let avg = s.average_js(); // nodes in input order: root (OOP), IP after check, IP facing a bet, OOP facing a bet
        let n = nv + na + nc;
        let root = &avg[..2 * n];
        let v_bet = root[n]; // value hand 0 betting
        let a_bet = root[n + nv]; // first air hand betting
        let ratio = a_bet * na as f32 / (v_bet * nv as f32);
        // IP facing a bet: the third decision node in input order: [OOP root (2n), IP after check (2n), OOP facing (2n), IP facing (2n)]
        let ip_facing = &avg[6 * n..8 * n];
        let call = ip_facing[n + nv + na];
        let want_ratio = (b / (p + b)) as f32;
        let want_call = (p / (p + b)) as f32;
        assert!(v_bet > 0.99, "value bets {}", v_bet);
        assert!((ratio - want_ratio).abs() < 0.01, "bluffs per value bet {} want {}", ratio, want_ratio);
        assert!((call - want_call).abs() < 0.01, "calls {} want {}", call, want_call);
        assert!(e / p < 0.0005, "exploitability {}% pot", 100.0 * e / p);
    }
}

#[test]
fn sixteen_bit_storage_converges_like_f32() {
    let (_, e32) = solve(clairvoyance(100.0, 75.0, 4, 9, 6), false, 600);
    let (s16, e16) = solve(clairvoyance(100.0, 75.0, 4, 9, 6), true, 600);
    assert!(e32 / 100.0 < 0.002 && e16 / 100.0 < 0.002, "f32 {} i16 {}", e32, e16);
    let s32 = Solver::new(clairvoyance(100.0, 75.0, 4, 9, 6), false);
    // 16-bit: half the bytes per entry, plus two f32 scales per decision node
    assert!(s16.storage() <= s32.storage() / 2 + 8 * 16, "{} vs {}", s16.storage(), s32.storage());
}

/// A turn game on `board` (four cards): one bet size per street, every hand of `hands` for both players
fn turn_game(board: [u8; 4], hands: &[(u8, u8)], weights: &dyn Fn(usize) -> (f64, f64), iso: bool) -> game::Game {
    let p0 = 100.0;
    let mut t = Tree::default();
    let mut river = |t: &mut Tree, c: [f64; 2]| {
        let ch = t.add(3, 0, [0.; 6]);
        let pot = p0 + c[0] + c[1];
        let mut sd = |t: &mut Tree, c2: [f64; 2]| t.showdown(p0, c2[0]);
        let r = street(t, p0, c, 0.75 * pot, &mut sd);
        t.set_kids(ch, &[r]);
        ch
    };
    street(&mut t, p0, [0., 0.], 66.0, &mut river);
    let (nodes, kids, pay) = t.flat();
    let mut cards = vec![];
    let (mut w0, mut w1) = (vec![], vec![]);
    for (i, &(a, b)) in hands.iter().enumerate() {
        cards.push(a);
        cards.push(b);
        let (x, y) = weights(i);
        w0.push(x);
        w1.push(y);
    }
    game::build(&Input { nodes: &nodes, kids: &kids, pay: &pay, cards: &cards, score: &[], w0: &w0, w1: &w1, board: &board, iso, lock_player: -1, lock: &[] }).unwrap()
}

fn all_hands(board: &[u8]) -> Vec<(u8, u8)> {
    let mut v = vec![];
    for a in 0..52u8 {
        for b in (a + 1)..52u8 {
            if !board.contains(&a) && !board.contains(&b) {
                v.push((a, b));
            }
        }
    }
    v
}

#[test]
fn suit_isomorphism_is_lossless() {
    // monotone turn (spades): A♠ T♠ 6♠ 3♠; ranges by rank only, so the three other suits are interchangeable
    let board = [12 * 4, 8 * 4, 4 * 4, 4];
    let hands: Vec<(u8, u8)> = all_hands(&board).into_iter().filter(|&(a, b)| (a >> 2) >= 7 || (b >> 2) >= 9).collect();
    let wf = |i: usize| -> (f64, f64) {
        let _ = i;
        (1.0, 1.0)
    };
    let gi = turn_game(board, &hands, &wf, true);
    let gn = turn_game(board, &hands, &wf, false);
    assert_eq!(gi.group_size, 6);
    assert_eq!(gi.deals.len(), 22);
    assert_eq!(gn.deals.len(), 48);
    let (mut si, ei) = solve(gi, false, 60);
    let (mut sn, en) = solve(gn, false, 60);
    let (ai, an) = (si.average_js(), sn.average_js());
    let worst = ai.iter().zip(an.iter()).map(|(x, y)| (x - y).abs()).fold(0.0f32, f32::max);
    assert!(worst < 2e-4, "strategies differ by up to {}", worst);
    assert!((ei - en).abs() <= 1e-4 * en.abs().max(1.0), "exploitability {} vs {}", ei, en);
}

#[test]
fn turn_game_converges() {
    let board = [11 * 4 + 1, 7 * 4 + 2, 3 * 4, 9 * 4 + 3];
    let hands: Vec<(u8, u8)> = all_hands(&board).into_iter().filter(|&(a, b)| (a >> 2) >= 8 || (b >> 2) >= 10).collect();
    let wf = |i: usize| -> (f64, f64) { (1.0, if i.is_multiple_of(3) { 0.5 } else { 1.0 }) };
    let g = turn_game(board, &hands, &wf, true);
    let (_, e) = solve(g, false, 300);
    assert!(e / 100.0 < 0.003, "exploitability {}% pot", 100.0 * e / 100.0);
}

#[cfg(feature = "threads")]
#[test]
fn threads_give_identical_results() {
    let board = [12 * 4, 8 * 4, 4 * 4 + 1, 4 + 1];
    let hands: Vec<(u8, u8)> = all_hands(&board).into_iter().filter(|&(a, b)| (a >> 2) >= 9 || (b >> 2) >= 10).collect();
    let wf = |_: usize| -> (f64, f64) { (1.0, 1.0) };
    let run = |threads: usize| {
        let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build().unwrap();
        pool.install(|| {
            let (mut s, e) = solve(turn_game(board, &hands, &wf, true), false, 25);
            (s.average_js(), e)
        })
    };
    let (a1, e1) = run(1);
    let (a4, e4) = run(4);
    assert_eq!(e1.to_bits(), e4.to_bits());
    assert!(a1.iter().zip(a4.iter()).all(|(x, y)| x.to_bits() == y.to_bits()));
}

/// A river game on `board` (five cards): one bet of 75% pot, every hand for both players with weights by index
fn river_game(board: [u8; 5]) -> game::Game {
    let p0 = 100.0;
    let mut t = Tree::default();
    let mut sd = |t: &mut Tree, c: [f64; 2]| t.showdown(p0, c[0]);
    street(&mut t, p0, [0., 0.], 75.0, &mut sd);
    let (nodes, kids, pay) = t.flat();
    let (mut cards, mut score, mut w0, mut w1) = (vec![], vec![], vec![], vec![]);
    for (i, (a, b)) in all_hands(&board).into_iter().enumerate() {
        cards.push(a);
        cards.push(b);
        let mut cs = vec![a, b];
        cs.extend_from_slice(&board);
        score.push(solver_wasm::eval::eval(&cs));
        w0.push(1.0 + (i % 5) as f64 * 0.25);
        w1.push(if i % 7 == 0 { 0.0 } else { 1.0 });
    }
    game::build(&Input { nodes: &nodes, kids: &kids, pay: &pay, cards: &cards, score: &score, w0: &w0, w1: &w1, board: &board, iso: false, lock_player: -1, lock: &[] }).unwrap()
}

#[test]
fn river_game_converges() {
    let (_, e) = solve(river_game([12 * 4, 9 * 4 + 1, 6 * 4 + 2, 3 * 4 + 3, 4 + 1]), false, 300);
    assert!(e / 100.0 < 0.002, "exploitability {}% pot", 100.0 * e / 100.0);
}

#[cfg(feature = "threads")]
#[test]
fn threads_give_identical_river_results() {
    // a full range (1081 hands): the river passes run by hand ranges and terminal batches in parallel
    let run = |threads: usize| {
        let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build().unwrap();
        pool.install(|| {
            let (mut s, e) = solve(river_game([12 * 4, 9 * 4 + 1, 6 * 4 + 2, 3 * 4 + 3, 4 + 1]), false, 40);
            (s.average_js(), e)
        })
    };
    let (a1, e1) = run(1);
    let (a6, e6) = run(6);
    assert_eq!(e1.to_bits(), e6.to_bits());
    assert!(a1.iter().zip(a6.iter()).all(|(x, y)| x.to_bits() == y.to_bits()));
}

#[test]
fn node_values_match_the_analytic_values() {
    // clairvoyance: at the root (OOP: check, bet) air is indifferent at 0 and a value bet earns P + B · P / (P + B)
    let (p, b, nv, na, nc) = (100.0, 60.0, 3, 7, 5);
    let (mut s, _) = solve(clairvoyance(p, b, nv, na, nc), false, 4000);
    let n = nv + na + nc;
    let v = s.node_values(0).expect("root is a decision node").1;
    assert_eq!(v.len(), 2 * n);
    let mass = nc as f64; // every IP hand, weight 1, shares no card with any OOP hand
    let air = nv;
    let (air_check, air_bet) = (v[air] as f64 / mass, v[n + air] as f64 / mass);
    let value_bet = v[n] as f64 / mass;
    assert!(air_check.abs() < 1e-6, "air checking {}", air_check);
    assert!(air_bet.abs() < 0.01 * p, "air betting {}", air_bet);
    let want = p + b * p / (p + b);
    assert!((value_bet - want).abs() < 0.01 * p, "value bet {} want {}", value_bet, want);
    assert!(s.node_values(2).is_none(), "a showdown has no values");
}

/// A turn game where OOP can check or shove: a called shove deals the river straight to a showdown (a chance node
/// whose child is a terminal); after check-check a river street with one 75% bet follows.
fn turn_shove_game(board: [u8; 4], hands: &[(u8, u8)], iso: bool) -> game::Game {
    let (p0, eff) = (100.0, 150.0);
    let mut t = Tree::default();
    let mut next = |t: &mut Tree, c: [f64; 2]| {
        let ch = t.add(3, 0, [0.; 6]);
        let kid = if c[0] >= eff {
            t.showdown(p0, c[0])
        } else {
            let mut sd = |t: &mut Tree, c2: [f64; 2]| t.showdown(p0, c2[0]);
            street(t, p0, c, 0.75 * (p0 + c[0] + c[1]), &mut sd)
        };
        t.set_kids(ch, &[kid]);
        ch
    };
    street(&mut t, p0, [0., 0.], eff, &mut next);
    let (nodes, kids, pay) = t.flat();
    let mut cards = vec![];
    let (mut w0, mut w1) = (vec![], vec![]);
    for (i, &(a, b)) in hands.iter().enumerate() {
        cards.push(a);
        cards.push(b);
        w0.push(1.0);
        w1.push(if i % 4 == 0 { 0.5 } else { 1.0 });
    }
    game::build(&Input { nodes: &nodes, kids: &kids, pay: &pay, cards: &cards, score: &[], w0: &w0, w1: &w1, board: &board, iso, lock_player: -1, lock: &[] }).unwrap()
}

#[test]
fn turn_shoves_deal_the_river_to_a_showdown() {
    let board = [12 * 4 + 2, 7 * 4, 5 * 4 + 1, 2 * 4 + 3];
    let hands: Vec<(u8, u8)> = all_hands(&board).into_iter().filter(|&(a, b)| (a >> 2) >= 9 || (b >> 2) >= 11).collect();
    let (mut si, ei) = solve(turn_shove_game(board, &hands, true), false, 200);
    let (mut sn, en) = solve(turn_shove_game(board, &hands, false), false, 200);
    assert!(ei / 100.0 < 0.004, "exploitability {}% pot", 100.0 * ei / 100.0);
    assert!((ei - en).abs() <= 1e-4 * en.abs().max(1.0), "iso {} vs plain {}", ei, en);
    // the values at the root agree with and without the suit symmetry, and OOP's range-weighted value is the
    // average strategy's value
    let (vi, vn) = (si.node_values(0).unwrap().1, sn.node_values(0).unwrap().1);
    let worst = vi.iter().zip(vn.iter()).map(|(x, y)| (x - y).abs()).fold(0.0f32, f32::max);
    assert!(worst < 0.05, "values differ by up to {} chips", worst);
}

#[test]
fn sixteen_bit_node_values_agree_with_f32() {
    let board = [12 * 4 + 2, 7 * 4, 5 * 4 + 1, 2 * 4 + 3];
    let hands: Vec<(u8, u8)> = all_hands(&board).into_iter().filter(|&(a, b)| (a >> 2) >= 9 || (b >> 2) >= 11).collect();
    let (mut s32, _) = solve(turn_shove_game(board, &hands, true), false, 150);
    let (mut s16, e16) = solve(turn_shove_game(board, &hands, true), true, 150);
    assert!(e16 / 100.0 < 0.006, "16-bit exploitability {}% pot", 100.0 * e16 / 100.0);
    let (a, b) = (s32.node_values(0).unwrap().1, s16.node_values(0).unwrap().1);
    // both converge to nearby strategies; the values are counterfactual (× opponent mass, up to ~400 hands)
    let worst = a.iter().zip(b.iter()).map(|(x, y)| (x - y).abs()).fold(0.0f32, f32::max);
    let scale = a.iter().fold(0.0f32, |m, x| m.max(x.abs()));
    assert!(worst < 0.02 * scale, "values differ by up to {} of {}", worst, scale);
}
