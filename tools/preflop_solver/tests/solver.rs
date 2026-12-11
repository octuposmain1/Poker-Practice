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
    let mut s = Solver::new(&tree, &fd, &eq, Opts { iters, boards: 4, eval_per_flop: 2, seed, check_every: 0, verbose: false, full_br: true });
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
    let pot = tree.nodes[leaf].contrib[0] + tree.nodes[leaf].contrib[1];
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
