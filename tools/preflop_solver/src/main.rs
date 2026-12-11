//! preflop_solver: solve a heads-up preflop spot and write v2 chart nodes.
//!   preflop_solver --spot hu_40bb --flops 25 --iters 2000 --out tmp_hu40.json
//! Options: --spot hu_40bb|hu_100bb|hu_20bb|hu_10bb_pf, --depth BB, --ante BB, --rake PCT,CAP (cap in bb),
//!   --open BB, --three MULT, --four MULT, --iso BB, --raise MULT (postflop raise-to, x the bet; 0 = all-in only), --pushfold, --flops N, --iters N, --boards N (per iteration),
//!   --eval N (runouts per flop for the final measure), --seed N, --check N (measure every N iterations),
//!   --flop-bets 33,75 --turn-bets 75 --river-bets 75, --buckets F,T,R, --threads N, --out FILE,
//!   --full-br (also measure against a best response that sees its exact cards)
use preflop_solver::buckets::{build_all, BucketCfg};
use preflop_solver::cards::{class_size, parse_class, NCL};
use preflop_solver::solver::{Opts, Solver};
use preflop_solver::tree::{Config, Kind, Tree};
use preflop_solver::{eqtab, export, flops};
use std::time::Instant;

fn peak_rss_mb() -> Option<f64> {
    let s = std::fs::read_to_string("/proc/self/status").ok()?;
    let l = s.lines().find(|l| l.starts_with("VmHWM:"))?;
    let kb: f64 = l.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb / 1024.0)
}

fn list(s: &str) -> Vec<f64> { s.split(',').filter(|x| !x.is_empty()).map(|x| x.trim().parse::<f64>().expect("a number") / 100.0).collect() }

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let get = |k: &str| args.iter().position(|a| a == k).map(|i| args.get(i + 1).cloned().unwrap_or_else(|| panic!("{k} needs a value")));
    let has = |k: &str| args.iter().any(|a| a == k);
    if has("--help") || has("-h") { println!("{}", include_str!("main.rs").lines().take_while(|l| l.starts_with("//!")).map(|l| l.trim_start_matches("//!")).collect::<Vec<_>>().join("\n")); return; }
    let mut cfg = Config::default();
    let spot = get("--spot").unwrap_or_else(|| "hu_40bb".into());
    match spot.as_str() {
        "hu_40bb" => cfg.depth = 40.0,
        "hu_100bb" => cfg.depth = 100.0,
        "hu_20bb" => cfg.depth = 20.0,
        "hu_10bb_pf" => { cfg.depth = 10.0; cfg.pushfold = true; }
        x => panic!("unknown --spot {x}"),
    }
    if let Some(v) = get("--depth") { cfg.depth = v.parse().unwrap(); }
    if let Some(v) = get("--ante") { cfg.ante = v.parse().unwrap(); }
    if let Some(v) = get("--rake") { let p: Vec<f64> = v.split(',').map(|x| x.parse().unwrap()).collect(); cfg.rake_pct = p[0]; cfg.rake_cap = *p.get(1).unwrap_or(&3.0); }
    if let Some(v) = get("--open") { cfg.open = Some(v.parse().unwrap()); }
    if let Some(v) = get("--three") { cfg.three_mult = v.parse().unwrap(); }
    if let Some(v) = get("--four") { cfg.four_mult = v.parse().unwrap(); }
    if let Some(v) = get("--iso") { cfg.iso = v.parse().unwrap(); }
    if let Some(v) = get("--raise") { cfg.raise_mult = v.parse().unwrap(); }
    if has("--pushfold") { cfg.pushfold = true; }
    if let Some(v) = get("--flop-bets") { cfg.flop_bets = list(&v); }
    if let Some(v) = get("--turn-bets") { cfg.turn_bets = list(&v); }
    if let Some(v) = get("--river-bets") { cfg.river_bets = list(&v); }
    if let Some(v) = get("--buckets") { let b: Vec<usize> = v.split(',').map(|x| x.parse().unwrap()).collect(); cfg.buckets = BucketCfg { flop_e: b[0], turn_e: b[1], river: b[2], ..BucketCfg::default() }; }
    let mut opts = Opts::default();
    let nflops: usize = get("--flops").map(|v| v.parse().unwrap()).unwrap_or(25);
    if let Some(v) = get("--iters") { opts.iters = v.parse().unwrap(); }
    if let Some(v) = get("--boards") { opts.boards = v.parse().unwrap(); }
    if let Some(v) = get("--eval") { opts.eval_per_flop = v.parse().unwrap(); }
    if let Some(v) = get("--seed") { opts.seed = v.parse().unwrap(); }
    if let Some(v) = get("--check") { opts.check_every = v.parse().unwrap(); }
    opts.verbose = true;
    opts.full_br = has("--full-br");
    if let Some(v) = get("--threads") { rayon::ThreadPoolBuilder::new().num_threads(v.parse().unwrap()).build_global().unwrap(); }

    let t0 = Instant::now();
    let tree = Tree::build(cfg.clone());
    let deals = tree.nodes.iter().filter(|n| n.kind == Kind::Deal).count();
    let decisions = tree.nodes.iter().filter(|n| n.kind == Kind::Decision).count();
    let eq = eqtab::exact();
    let subset = if deals > 0 { flops::subset(nflops) } else { vec![] };
    let mut fd = build_all(&subset, &cfg.buckets);
    let (cal0, cal1) = preflop_solver::buckets::calibrate(&mut fd, &eq);
    let t_pre = t0.elapsed().as_secs_f64();
    println!("spot {spot}: {}bb heads-up {}{}, open {}bb, 3-bet x{}, 4-bet x{}; {} decision nodes, {} flop leaves, {} infosets",
        cfg.depth, cfg.format(), if cfg.rake_pct > 0.0 { format!(", rake {}% cap {}bb", 100.0 * cfg.rake_pct, cfg.rake_cap) } else { String::new() },
        cfg.open_size(), cfg.three_mult, cfg.four_mult, decisions, deals, tree.n_info);
    println!("flops: {} of the 1,755 canonical flops; buckets flop {} turn {} river {}; precompute {:.1}s", fd.len(), cfg.buckets.n(1), cfg.buckets.n(2), cfg.buckets.n(3), t_pre);
    if !fd.is_empty() { println!("flop weights calibrated to the exact all-in equities: class equity error mean {:.2} / worst {:.2} points, was {:.2} / {:.2}", 100.0 * cal1[0], 100.0 * cal1[1], 100.0 * cal0[0], 100.0 * cal0[1]); }
    let mut s = Solver::new(&tree, &fd, &eq, opts.clone());
    let t1 = Instant::now();
    let m = s.run();
    let t_solve = t1.elapsed().as_secs_f64();
    let est = fd.iter().map(|d| d.bytes()).sum::<usize>() + tree.n_info * 16 + rayon::current_num_threads() * 3 * 1326 * 8 * 64;
    println!("solve: {} iterations x {} boards in {:.1}s ({:.1} iterations/s, {} threads)", opts.iters, opts.boards, t_solve, opts.iters as f64 / t_solve, rayon::current_num_threads());
    println!("memory: estimate {:.0} MB; peak RSS {}", est as f64 / 1048576.0, peak_rss_mb().map(|x| format!("{x:.0} MB")).unwrap_or_else(|| "n/a on this OS".into()));
    for (it, e) in &s.history { println!("convergence: iteration {it:>6} exploitability {e:.4} bb/hand ({:.1} mbb/hand)", 1000.0 * e); }
    if opts.full_br { println!("exploitability against a full-information best response (abstraction error included): {:.4} bb/hand", m.expl_full); }
    println!("values (bb/hand): button {:+.4}, big blind {:+.4}, expected rake {:.4}, sum + rake {:+.2e}", m.v[0], m.v[1], m.rake, m.v[0] + m.v[1] + m.rake);
    let outs = export::nodes(&s);
    let keys = ["AA", "KK", "AKs", "JTs", "Q9s", "72o"];
    for o in &outs {
        let (mut sh, mut w) = ([0.0; 3], 0.0);
        for c in 0..NCL { let n = class_size(c) as f64; for a in 0..3 { sh[a] += n * o.strat[c][a]; } w += n; }
        println!("{} {} ({}): fold {:.1}% call {:.1}% raise {:.1}%", o.pos, o.sit, o.sz.map(|x| format!("raise to {x}bb")).unwrap_or_else(|| if o.jam { "raise = all-in".into() } else { "no raise".into() }),
            100.0 * sh[0] / w, 100.0 * sh[1] / w, 100.0 * sh[2] / w);
        for k in keys {
            let c = parse_class(k).unwrap();
            println!("   {:<4} f/c/r {:>5.1}% {:>5.1}% {:>5.1}%   EV call {:+.3} raise {:+.3}", k, 100.0 * o.strat[c][0], 100.0 * o.strat[c][1], 100.0 * o.strat[c][2], o.ev[c][1], o.ev[c][2]);
        }
    }
    if let Some(out) = get("--out") {
        let meta = vec![("generator", "tools/preflop_solver".to_string()), ("spot", spot.clone()), ("flops", fd.len().to_string()), ("iters", opts.iters.to_string()),
            ("boards", opts.boards.to_string()), ("seed", opts.seed.to_string()), ("solve_s", format!("{t_solve:.1}"))];
        std::fs::write(&out, export::to_json(&s, &outs, &m, &meta)).expect("write --out");
        println!("wrote {} nodes to {out}", outs.len());
    }
}
