//! cargo test --release (inside tools/preflop_solver/)
use preflop_solver::buckets::{build_all, BucketCfg, FlopData, NV};
use preflop_solver::cards::{class_name, class_size, combos, parse_class, NC, NCL};
use preflop_solver::eval::{category, eval};
use preflop_solver::flops::{canonical, is_paired, subset, suit_pattern};
use preflop_solver::solver::{Measure, Opts, Solver};
use preflop_solver::tree::{Config, Tree};
use preflop_solver::{eqtab, export};

fn fixture(name: &str) -> String { std::fs::read_to_string(format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))).unwrap() }
fn nums(text: &str, key: &str) -> Vec<f64> {
    let at = text.find(&format!("\"{key}\":")).unwrap_or_else(|| panic!("no {key}"));
    let r = &text[at..]; let (o, c) = (r.find('[').unwrap(), r.find(']').unwrap());
    r[o + 1..c].split(',').map(|x| x.trim().parse().unwrap()).collect()
}
fn strs(text: &str, key: &str) -> Vec<String> {
    let at = text.find(&format!("\"{key}\":")).unwrap(); let r = &text[at..]; let (o, c) = (r.find('[').unwrap(), r.find(']').unwrap());
    r[o + 1..c].split(',').map(|x| x.trim().trim_matches('"').to_string()).collect()
}

#[test]
fn class_order_matches_core_js() {
    let f = fixture("classes.json");
    let names = strs(&f, "names");
    assert_eq!(names.len(), NCL);
    for (k, n) in names.iter().enumerate() { assert_eq!(&class_name(k), n, "class {k}"); assert_eq!(parse_class(n), Some(k)); }
    let (ca, cbb, ccl) = (nums(&f, "ca"), nums(&f, "cb"), nums(&f, "ccl"));
    let cb = combos();
    for k in 0..NC { assert_eq!((cb.a[k] as f64, cb.b[k] as f64, cb.cls[k] as f64), (ca[k], cbb[k], ccl[k]), "combo {k}"); }
    for (n, k) in [("AA", 0), ("AKs", 1), ("AKo", 13), ("72o", 163), ("22", 168)] { assert_eq!(parse_class(n), Some(k), "{n}"); }
    assert_eq!((0..NCL).map(class_size).sum::<usize>(), NC);
}

#[test]
fn evaluator_counts_every_five_card_hand() {
    let mut cnt = [0u64; 9];
    let mut h = [0u8; 5];
    for a in 0..52u8 { h[0] = a; for b in 0..a { h[1] = b; for c in 0..b { h[2] = c; for d in 0..c { h[3] = d; for e in 0..d { h[4] = e;
        cnt[category(eval(&h)) as usize] += 1;
    } } } } }
    assert_eq!(cnt, [1302540, 1098240, 123552, 54912, 10200, 5108, 3744, 624, 40]);
    // 7 cards pick the best five: a wheel straight flush beats quads, two trips make a full house
    let c = |s: &str| preflop_solver::cards::parse_card(s).unwrap();
    assert_eq!(category(eval(&[c("Ah"), c("2h"), c("3h"), c("4h"), c("5h"), c("Ks"), c("Kd")])), 8);
    assert_eq!(category(eval(&[c("Ah"), c("Ad"), c("As"), c("Kh"), c("Kd"), c("Ks"), c("2c")])), 6);
    assert!(eval(&[c("Ah"), c("Ad"), c("Kh"), c("Kd"), c("Qs"), c("Qc"), c("2c")]) > eval(&[c("Ah"), c("Ad"), c("Kh"), c("Kd"), c("Js"), c("Jc"), c("Tc")]));
}

#[test]
fn calibrated_flop_weights_keep_a_floor_and_small_subsets_stay_finite() {
    let eq = eqtab::exact();
    let bc = BucketCfg { flop_e: 2, turn_e: 2, river: 2, draw: 0.08 };
    for n in [4usize, 25, 49] {
        let mut fd = build_all(&subset(n), &bc);
        let (_, after) = preflop_solver::buckets::calibrate(&mut fd, &eq);
        let (lo, hi) = fd.iter().fold((1f64, 0f64), |(a, b), d| (a.min(d.weight), b.max(d.weight)));
        eprintln!("{n} flops: weights {lo:.4}..{hi:.4} (equal share {:.4}), check-down error mean {:.2} / worst {:.2} points", 1.0 / n as f64, 100.0 * after[0], 100.0 * after[1]);
        assert!(lo >= 0.999 * preflop_solver::buckets::FLOOR / n as f64, "{n} flops: smallest weight {lo}");
        assert!((fd.iter().map(|d| d.weight).sum::<f64>() - 1.0).abs() < 1e-9);
        if n >= 25 { assert!(after[0] < 0.010 && after[1] < 0.045, "{n} flops: error {:?}", after); }
    }
    // four flops: a short solve stays finite and zero-sum
    let cfg = Config { depth: 20.0, buckets: bc, ..Config::default() };
    let tree = Tree::build(cfg.clone());
    let mut fd = build_all(&subset(4), &cfg.buckets);
    preflop_solver::buckets::calibrate(&mut fd, &eq);
    let mut s = Solver::new(&tree, &fd, &eq, Opts { iters: 20, eval_per_flop: 4, ..Opts::default() });
    let m = s.run();
    assert!(m.v.iter().all(|x| x.is_finite() && x.abs() < 50.0) && m.expl.is_finite(), "{:?} expl {}", m.v, m.expl);
    assert!((m.v[0] + m.v[1]).abs() < 1e-6);
}

#[test]
fn range_aware_buckets_cover_every_valid_combo_on_any_thread_count() {
    use preflop_solver::buckets::{rebucket_all, RefRanges};
    let bc = BucketCfg { flop_e: 4, turn_e: 4, river: 6, draw: 0.08 };
    // synthetic reference ranges: strong hands for the opener, a wider range for the other player
    let cb = combos();
    let w = |lo: f64| (0..NC).map(|k| { let r = (cb.a[k] >> 2).max(cb.b[k] >> 2) as f64; if r >= lo { 1.0 } else { 0.05 } }).collect::<Vec<f64>>();
    let rr = RefRanges { w: [[w(9.0), w(6.0)], [w(11.0), w(9.0)]] };
    let build = |threads: usize| {
        let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build().unwrap();
        pool.install(|| { let mut fd = build_all(&subset(4), &bc); rebucket_all(&mut fd, &rr, &bc); fd })
    };
    let (a, b) = (build(1), build(4));
    for (x, y) in a.iter().zip(&b) { assert_eq!((&x.rflop, &x.rturn, &x.rriver), (&y.rflop, &y.rturn, &y.rriver), "thread count changed the buckets"); }
    for d in &a {
        assert_eq!((d.rflop.len(), d.rturn.len(), d.rriver.len()), (4, 4, 4));
        for tbl in 0..4 {
            for k in 0..NC {
                let ok = cb.mask[k] & d.mask == 0;
                assert_eq!(ok, (d.rflop[tbl][k] as usize) < bc.n(1), "flop combo {k}");
                for t in 0..49 {
                    let ok = ok && cb.mask[k] & (1u64 << d.rest[t]) == 0;
                    assert_eq!(ok, (d.rturn[tbl][t * NC + k] as usize) < bc.n(2), "turn combo {k}");
                }
            }
            for p in 0..preflop_solver::buckets::NP { for &k in &d.sd_order[p * NV..(p + 1) * NV] { assert!((d.rriver[tbl][p * NC + k as usize] as usize) < bc.n(3)); } }
            // every bucket is used on the flop
            let mut used = vec![false; bc.n(1)];
            for k in 0..NC { if cb.mask[k] & d.mask == 0 { used[d.rflop[tbl][k] as usize] = true; } }
            assert!(used.iter().all(|&u| u), "table {tbl}: unused flop buckets");
        }
    }
}

#[test]
fn flop_subsets_are_weighted_and_valid() {
    let all = canonical();
    assert_eq!(all.len(), 1755);
    assert_eq!(all.iter().map(|x| x.1).sum::<u32>(), 22100);
    for n in [25, 49] {
        let s = subset(n);
        assert_eq!(s.len(), n);
        let w: f64 = s.iter().map(|f| f.weight).sum();
        assert!((w - 1.0).abs() < 1e-6, "weights sum to {w}");
        for f in &s {
            assert!(f.weight > 0.0 && f.cards.iter().all(|&c| c < 52));
            assert!(f.cards[0] != f.cards[1] && f.cards[1] != f.cards[2] && f.cards[0] != f.cards[2]);
        }
        let mut seen = std::collections::BTreeSet::new();
        assert!(s.iter().all(|f| seen.insert(f.cards)), "distinct flops");
        assert!(s.iter().any(|f| is_paired(&f.cards)) && s.iter().any(|f| suit_pattern(&f.cards) == 2));
        assert!(s.iter().any(|f| suit_pattern(&f.cards) == 1 && !is_paired(&f.cards)) && s.iter().any(|f| suit_pattern(&f.cards) == 0 && !is_paired(&f.cards)));
        // the weight of paired and monotone flops stays near their true shares (17% and 5%)
        let wp: f64 = s.iter().filter(|f| is_paired(&f.cards)).map(|f| f.weight).sum();
        let wm: f64 = s.iter().filter(|f| suit_pattern(&f.cards) == 2).map(|f| f.weight).sum();
        assert!((wp - 3744.0 / 22100.0).abs() < 0.02 && (wm - 1144.0 / 22100.0).abs() < 0.02, "paired {wp}, monotone {wm}");
        assert_eq!(subset(n).iter().map(|f| f.cards).collect::<Vec<_>>(), s.iter().map(|f| f.cards).collect::<Vec<_>>(), "deterministic");
    }
}

#[test]
fn buckets_cover_every_valid_combo() {
    let s = subset(4);
    let bc = BucketCfg::default();
    let d = FlopData::new(&s[0], &bc);
    let cb = combos();
    for k in 0..NC {
        let valid = cb.mask[k] & d.mask == 0;
        assert_eq!(d.flop_b[k] != 255, valid);
        if valid { assert!((d.flop_b[k] as usize) < bc.n(1)); }
    }
    assert!(d.river_b.iter().filter(|&&b| b != 255).all(|&b| (b as usize) < bc.n(3)));
    assert_eq!(d.sd_order.len(), 1176 * NV);
}

fn small(cfg: Config, iters: usize, seed: u64) -> (String, Measure) {
    let tree = Tree::build(cfg.clone());
    let eq = eqtab::exact();
    let fd = build_all(&subset(6), &cfg.buckets);
    let mut s = Solver::new(&tree, &fd, &eq, Opts { iters, eval_per_flop: 2, seed, full_br: true, ..Opts::default() });
    let m = s.run();
    let outs = export::nodes(&s);
    (export::to_json(&s, &outs, &m, &[]), m)
}
fn small_cfg() -> Config { Config { depth: 20.0, buckets: BucketCfg { flop_e: 4, turn_e: 4, river: 6, draw: 0.08 }, ..Config::default() } }

#[test]
fn zero_sum_and_rake_conservation() {
    let (_, m) = small(small_cfg(), 30, 7);
    assert!((m.v[0] + m.v[1]).abs() < 1e-9, "unraked: {} + {}", m.v[0], m.v[1]);
    assert!(m.rake == 0.0);
    assert!(m.expl > 0.0 && m.br[0] >= m.v[0] - 1e-12 && m.br[1] >= m.v[1] - 1e-12 && m.expl_full >= m.expl - 1e-12);
    let (_, r) = small(Config { rake_pct: 0.05, rake_cap: 3.0, ..small_cfg() }, 30, 7);
    assert!(r.rake > 0.0 && (r.v[0] + r.v[1] + r.rake).abs() < 1e-9, "raked: {} + {} + rake {}", r.v[0], r.v[1], r.rake);
}

#[test]
fn pushfold_matches_the_apps_solution() {
    let f = fixture("pushfold_10bb.json");
    let (push, call, evp, evc) = (nums(&f, "push"), nums(&f, "call"), nums(&f, "evPush"), nums(&f, "evCall"));
    let cfg = Config { depth: 10.0, pushfold: true, ..Config::default() };
    let tree = Tree::build(cfg);
    let eq = eqtab::exact();
    let mut s = Solver::new(&tree, &[], &eq, Opts { iters: 4000, ..Opts::default() });
    s.run();
    let outs = export::nodes(&s);
    let (sb, bb) = (&outs[0], &outs[1]);
    assert_eq!((sb.sit.as_str(), bb.sit.as_str(), sb.jam), ("rfi", "vsJam@BTN", true));
    let (mut wp, mut wc, mut jp, mut jc, mut dp, mut dc, mut w, mut evd) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0f64);
    for c in 0..NCL {
        let n = class_size(c) as f64; w += n;
        wp += n * sb.strat[c][2]; jp += n * push[c]; wc += n * bb.strat[c][1]; jc += n * call[c];
        dp += n * (sb.strat[c][2] - push[c]).abs(); dc += n * (bb.strat[c][1] - call[c]).abs();
        evd = evd.max((sb.ev[c][2] - evp[c]).abs()).max((bb.ev[c][1] - evc[c]).abs());
    }
    let (wp, jp, wc, jc, dp, dc) = (wp / w, jp / w, wc / w, jc / w, dp / w, dc / w);
    eprintln!("push {wp:.4} (app {jp:.4}), call {wc:.4} (app {jc:.4}), mean |diff| {dp:.4} / {dc:.4}, worst EV diff {evd:.4}bb");
    assert!((wp - jp).abs() < 0.002 && (wc - jc).abs() < 0.002, "shares");
    assert!(dp < 0.01 && dc < 0.01, "per-class shares");
    assert!(evd < 0.005, "EVs within 0.005bb");
    assert_eq!(sb.ev[parse_class("72o").unwrap()][0], 0.0);
}

#[test]
fn same_seed_same_output_on_any_thread_count() {
    let run = |threads: usize| rayon::ThreadPoolBuilder::new().num_threads(threads).build().unwrap().install(|| small(small_cfg(), 12, 99).0);
    let (a, b, c) = (run(1), run(3), run(3));
    assert_eq!(a, b, "1 thread vs 3");
    assert_eq!(b, c, "repeat");
    assert_ne!(a, small(small_cfg(), 12, 100).0, "another seed differs");
}

#[test]
fn checked_down_flops_pay_the_exact_preflop_equity() {
    // no postflop bets: a flop leaf is worth the hand's all-in equity; the weighted flop subset and the card-removal
    // weights must give back the exact enumeration's equity against a uniform hand
    let cfg = Config { depth: 20.0, flop_bets: vec![], turn_bets: vec![], river_bets: vec![], post_allin: false, ..Config::default() };
    let tree = Tree::build(cfg.clone());
    let eq = eqtab::exact();
    let mut fd = build_all(&subset(49), &cfg.buckets);
    let (b, a) = preflop_solver::buckets::calibrate(&mut fd, &eq);
    eprintln!("calibration: mean {:.4} worst {:.4}, was {:.4} / {:.4}", a[0], a[1], b[0], b[1]);
    let mut s = Solver::new(&tree, &fd, &eq, Opts { eval_per_flop: 300, ..Opts::default() });
    let leaf = tree.nodes.iter().position(|n| n.kind == preflop_solver::tree::Kind::Deal).unwrap();
    let pot = tree.nodes[leaf].pot();
    let ones = vec![1.0; NC];
    let boards = s.eval_boards();
    let v = s.leaf_value(leaf, 0, &ones, &ones, &boards);
    let cb = combos();
    let mut worst = 0f64; let mut sum = 0.0;
    for c in 0..NCL {
        // exact: equity against a uniform card-disjoint hand
        let (mut e, mut w) = (0.0, 0.0);
        for d in 0..NCL {
            let n = cb.of_class[c].iter().map(|&i| cb.of_class[d].iter().filter(|&&j| cb.mask[i as usize] & cb.mask[j as usize] == 0).count()).sum::<usize>() as f64;
            e += n * eq[c * NCL + d]; w += n;
        }
        let exact = e / w * pot - pot / 2.0;
        let app = cb.of_class[c].iter().map(|&i| v[i as usize]).sum::<f64>() / (cb.of_class[c].len() as f64 * 1225.0);
        worst = worst.max((app - exact).abs()); sum += (app - exact).abs();
    }
    eprintln!("check-down leaf vs exact equity: mean |error| {:.4}bb, worst {:.4}bb (pot {pot}bb)", sum / NCL as f64, worst);
    assert!(worst < 0.06 && sum / (NCL as f64) < 0.02);
}

/// every street's first decision belongs to the out-of-position seat: the big blind heads-up, the small blind against
/// the big blind, the opener against the button
fn first_actors(tree: &Tree) -> usize {
    use preflop_solver::tree::Kind;
    let mut n = 0;
    for (id, node) in tree.nodes.iter().enumerate() {
        for &c in &node.children {
            let ch = &tree.nodes[c];
            let new_street = node.kind == Kind::Deal || (ch.street > node.street && node.street > 0);
            if !new_street || ch.kind != Kind::Decision { continue; }
            let oop = ch.sub.pair[ch.sub.oop_player as usize];
            assert_eq!(ch.player, oop, "node {id} -> {c}: street {} opens with seat {}, want {}", ch.street, ch.player, oop);
            let other = ch.sub.pair[1 - ch.sub.oop_player as usize];
            assert!(tree.cfg.post_order(oop as usize) < tree.cfg.post_order(other as usize));
            n += 1;
        }
    }
    n
}

fn conservation(cfg: Config, iters: usize, eval: usize) -> (Measure, String) {
    let tree = Tree::build(cfg.clone());
    let eq = eqtab::exact();
    let fd = build_all(&subset(6), &cfg.buckets);
    let mut s = Solver::new(&tree, &fd, &eq, Opts { iters, eval_per_flop: eval, seed: 3, ..Opts::default() });
    let m = s.run();
    let outs = export::nodes(&s);
    (m.clone(), export::to_json(&s, &outs, &m, &[]))
}
fn tiny(c: Config) -> Config { Config { buckets: BucketCfg { flop_e: 3, turn_e: 3, river: 4, draw: 0.08 }, flop_bets: vec![0.75], turn_bets: vec![], river_bets: vec![0.75], ..c } }

#[test]
fn out_of_position_seat_acts_first_and_the_game_stays_zero_sum() {
    // heads-up: the big blind is out of position; at 6-max the small blind opener is out of position against the big
    // blind, and the under-the-gun opener against the button
    let hu = Tree::build(Config::default());
    let sb = Tree::build(Config::six("SB", 40.0));
    let utg = Tree::build(Config::six("UTG", 40.0));
    assert!(first_actors(&hu) > 0 && first_actors(&sb) > 0 && first_actors(&utg) > 0);
    let pos = |t: &Tree, s: u8| t.cfg.pos(s as usize);
    let d = sb.nodes.iter().find(|n| n.kind == preflop_solver::tree::Kind::Deal).unwrap();
    assert_eq!((pos(&sb, d.sub.pair[d.sub.oop_player as usize]), sb.nodes[d.children[0]].player), ("SB", 4));
    let vs_btn = utg.nodes.iter().find(|n| n.kind == preflop_solver::tree::Kind::Deal && n.sub.pair[1] == 3).unwrap();
    assert_eq!(pos(&utg, utg.nodes[vs_btn.children[0]].player), "UTG");
    assert!((vs_btn.sub.dead_pot - 1.5).abs() < 1e-12, "the blinds are dead money: {}", vs_btn.sub.dead_pot);
    // zero-sum: exact without a flop (push/fold) and heads-up, within the runout sampling of the dead blinds after a flop
    for o in ["SB", "UTG"] {
        let (m, _) = conservation(Config { pushfold: true, ..Config::six(o, 10.0) }, 20, 1);
        assert!(m.v.iter().sum::<f64>().abs() < 1e-9, "{o} push/fold: {:?}", m.v);
    }
    let (m, _) = conservation(tiny(Config::six("SB", 20.0)), 8, 4);
    assert!(m.v.iter().sum::<f64>().abs() < 1e-9, "SB vs BB: {:?}", m.v);
    let (m, _) = conservation(tiny(Config::six("UTG", 20.0)), 8, 16);
    assert!(m.v.iter().sum::<f64>().abs() < 5e-3, "UTG: {:?}", m.v);
}

#[test]
fn six_max_cutoff_conserves_chips_and_exports_six_max_nodes() {
    let cfg = Config { rake_pct: 0.05, rake_cap: 3.0, ante: 0.1, ..tiny(Config::six("CO", 30.0)) };
    let (m, json) = conservation(Config { pushfold: true, ..cfg.clone() }, 20, 1);
    assert!((m.v.iter().sum::<f64>() + m.rake).abs() < 1e-9, "push/fold: {:?} + rake {}", m.v, m.rake);
    assert!(m.v[0] < 0.0 && (m.v[0] - m.v[1]).abs() < 1e-12, "UTG and HJ fold first and lose the ante: {:?}", m.v);
    assert!(json.contains("\"sit\": \"vsJam@CO\"") && json.contains("\"n\": 6"));
    let (m, json) = conservation(cfg, 8, 16);
    let sum = m.v.iter().sum::<f64>() + m.rake;
    eprintln!("6-max CO: {:?}, rake {:.4}, sum + rake {sum:+.2e}", m.v, m.rake);
    assert!(m.rake > 0.0 && sum.abs() < 5e-3, "seats {:?} + rake {}", m.v, m.rake);
    for sit in ["rfi", "vsOpen@CO", "vs3bet@BTN", "vs3bet@SB", "vs3bet@BB", "vs4bet@CO"] { assert!(json.contains(&format!("\"sit\": \"{sit}\"")), "{sit}"); }
    assert_eq!(json.matches("\"n\": 6").count(), json.matches("\"format\"").count());
    for pos in ["CO", "BTN", "SB", "BB"] { assert!(json.contains(&format!("\"pos\": \"{pos}\""))); }
}

#[test]
fn nine_max_conserves_chips_and_exports_nine_max_nodes() {
    let cfg = Config { rake_pct: 0.05, rake_cap: 3.0, ..tiny(Config::ring(9, "LJ", 30.0)) };
    let t = Tree::build(cfg.clone());
    assert_eq!((t.cfg.pos(t.cfg.opener), t.cfg.defenders().len()), ("LJ", 5));
    assert!(first_actors(&t) > 0);
    let (m, json) = conservation(Config { pushfold: true, ..cfg.clone() }, 20, 1);
    assert!((m.v.iter().sum::<f64>() + m.rake).abs() < 1e-9, "push/fold: {:?} + rake {}", m.v, m.rake);
    assert!(json.contains("\"sit\": \"vsJam@LJ\""));
    let (m, json) = conservation(cfg, 6, 16);
    let sum = m.v.iter().sum::<f64>() + m.rake;
    eprintln!("9-max LJ: {:?}, rake {:.4}, sum + rake {sum:+.2e}", m.v, m.rake);
    assert!(m.rake > 0.0 && sum.abs() < 5e-3, "seats {:?} + rake {}", m.v, m.rake);
    assert_eq!(json.matches("\"n\": 9").count(), json.matches("\"format\"").count());
    for sit in ["rfi", "vsOpen@LJ", "vs3bet@HJ", "vs3bet@CO", "vs3bet@BTN", "vs3bet@SB", "vs3bet@BB", "vs4bet@LJ"] { assert!(json.contains(&format!("\"sit\": \"{sit}\"")), "{sit}"); }
    // UTG, UTG+1 and MP folded before the opener: they lose nothing without an ante
    assert!(m.v[..3].iter().all(|&x| x == 0.0));
}

#[test]
fn big_blind_ante_matches_the_app_and_conserves_chips() {
    // game.js: the big blind alone posts an ante of 1bb, dead, out of its own stack; keys read mtt+ante
    let cfg = Config { mtt: true, bb_ante: 1.0, ..tiny(Config::six("CO", 20.0)) };
    let t = Tree::build(cfg.clone());
    let co_bb = t.nodes.iter().find(|n| n.kind == preflop_solver::tree::Kind::Deal && n.sub.pair[1] == 5).unwrap();
    let co_btn = t.nodes.iter().find(|n| n.kind == preflop_solver::tree::Kind::Deal && n.sub.pair[1] == 3).unwrap();
    // dead: SB 0.5 + the ante 1 (against the button, the big blind's 1 is dead too); effective stack 19bb against the big blind
    assert!((co_bb.sub.dead_pot - 1.5).abs() < 1e-12 && (co_bb.sub.cap - 19.0).abs() < 1e-12);
    assert!((co_btn.sub.dead_pot - 2.5).abs() < 1e-12 && (co_btn.sub.cap - 20.0).abs() < 1e-12);
    // a shove is capped at the big blind's 19bb when only the big blind is left
    let pf = Tree::build(Config { pushfold: true, ..cfg.clone() });
    let allin_bb = pf.nodes.iter().find(|n| n.kind == preflop_solver::tree::Kind::AllinPre && n.sub.pair[1] == 5).unwrap();
    assert_eq!(allin_bb.contrib, [19.0, 19.0]);
    let (m, _) = conservation(Config { pushfold: true, ..cfg.clone() }, 20, 1);
    assert!(m.v.iter().sum::<f64>().abs() < 1e-9, "push/fold: {:?}", m.v);
    let (m, json) = conservation(cfg, 8, 16);
    eprintln!("6-max CO mtt+ante: {:?}, sum {:+.2e}", m.v, m.v.iter().sum::<f64>());
    assert!(m.rake == 0.0 && m.v.iter().sum::<f64>().abs() < 5e-3, "{:?}", m.v);
    assert!(json.contains("\"format\": \"mtt+ante\"") && !json.contains("\"format\": \"cash"));
    // the big blind's nodes and the opener's nodes against it sit at the app's effective stack, 19bb
    assert!(json.contains("\"pos\": \"BB\", \"sit\": \"vsOpen@CO\", \"depth\": 19") && json.contains("\"pos\": \"CO\", \"sit\": \"vs3bet@BB\", \"depth\": 19"));
    assert!(json.contains("\"pos\": \"CO\", \"sit\": \"rfi\", \"depth\": 20"));
}
