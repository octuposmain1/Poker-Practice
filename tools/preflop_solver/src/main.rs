//! preflop_solver: solve a preflop spot and write v2 chart nodes.
//!   preflop_solver --spot hu_40bb --flops 25 --iters 2000 --out tmp_hu40.json
//!   preflop_solver --spot 6m_rfi_CO --depth 100 --rake 0.05,3 --out tmp_6m_co.json
//! Options: --spot hu_40bb|hu_100bb|hu_20bb|hu_10bb_pf|6m_rfi_<UTG|HJ|CO|BTN|SB>|9m_rfi_<UTG|UTG+1|MP|LJ|HJ|CO|BTN|SB>,
//!   --depth BB (6- and 9-max default 100), --mtt (tournament chart keys), --bb-ante (the app's big-blind ante: 1bb
//!   from the big blind, dead; format +ante), --ante BB (every seat; analysis only, not exportable), --rake PCT,CAP (cap in bb), --open BB, --three IP,OOP (3-bet multiples,
//!   default 3,4), --four IP,OOP (4-bet multiples, default 2.2,2.6), --iso BB, --no-limp, --limp,
//!   --raise MULT (postflop raise-to, x the bet; 0 = all-in only), --no-post-allin, --pushfold, --flops N, --iters N,
//!   --runouts-per-flop K (turn-river runouts per flop per iteration), --eval N (runouts per flop for the measure, default 64),
//!   --dcfr A,B,G (discount exponents, default 1.5,0.5,2), --cfr-plus (negative regrets to 0), --range-blind (postflop
//!   regrets not weighted by own reach, as before 4C-2), --seed N,
//!   --check N (measure every N iterations), --flop-bets 33,75 --turn-bets 75 --river-bets 75, --buckets F,T,R,
//!   --range-buckets (range- and potential-aware buckets from a pilot solve), --pilot N (its iterations, default 150),
//!   --threads N, --out FILE, --full-br (also measure against a best response that sees its exact cards)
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
fn pair(s: &str) -> (f64, f64) { let v: Vec<f64> = s.split(',').map(|x| x.trim().parse().expect("a number")).collect(); (v[0], *v.get(1).unwrap_or(&v[0])) }

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let get = |k: &str| args.iter().position(|a| a == k).map(|i| args.get(i + 1).cloned().unwrap_or_else(|| panic!("{k} needs a value")));
    let has = |k: &str| args.iter().any(|a| a == k);
    if has("--help") || has("-h") { println!("{}", include_str!("main.rs").lines().take_while(|l| l.starts_with("//!")).map(|l| l.trim_start_matches("//!")).collect::<Vec<_>>().join("\n")); return; }
    let spot = get("--spot").unwrap_or_else(|| "hu_40bb".into());
    let mut cfg = match spot.as_str() {
        "hu_40bb" => Config { depth: 40.0, ..Config::default() },
        "hu_100bb" => Config { depth: 100.0, ..Config::default() },
        "hu_20bb" => Config { depth: 20.0, ..Config::default() },
        "hu_10bb_pf" => Config { depth: 10.0, pushfold: true, ..Config::default() },
        x if x.starts_with("6m_rfi_") => Config::ring(6, &x[7..], 100.0),
        x if x.starts_with("9m_rfi_") => Config::ring(9, &x[7..], 100.0),
        x => panic!("unknown --spot {x}"),
    };
    if let Some(v) = get("--depth") { cfg.depth = v.parse().unwrap(); }
    if let Some(v) = get("--ante") { cfg.ante = v.parse().unwrap(); }
    if has("--mtt") { cfg.mtt = true; }
    if has("--bb-ante") { cfg.bb_ante = 1.0; }
    if let Some(v) = get("--rake") { let p: Vec<f64> = v.split(',').map(|x| x.parse().unwrap()).collect(); cfg.rake_pct = p[0]; cfg.rake_cap = *p.get(1).unwrap_or(&3.0); }
    if let Some(v) = get("--open") { cfg.open = Some(v.parse().unwrap()); }
    if let Some(v) = get("--three") { (cfg.three_ip, cfg.three_oop) = pair(&v); }
    if let Some(v) = get("--four") { (cfg.four_ip, cfg.four_oop) = pair(&v); }
    if let Some(v) = get("--iso") { cfg.iso = v.parse().unwrap(); }
    if let Some(v) = get("--raise") { cfg.raise_mult = v.parse().unwrap(); }
    if has("--no-limp") { cfg.limp = false; }
    if has("--limp") { cfg.limp = true; }
    if has("--pushfold") { cfg.pushfold = true; }
    if has("--no-post-allin") { cfg.post_allin = false; }
    let range_buckets = has("--range-buckets");
    let pilot_iters: usize = get("--pilot").map(|v| v.parse().unwrap()).unwrap_or(150);
    if let Some(v) = get("--flop-bets") { cfg.flop_bets = list(&v); }
    if let Some(v) = get("--turn-bets") { cfg.turn_bets = list(&v); }
    if let Some(v) = get("--river-bets") { cfg.river_bets = list(&v); }
    if let Some(v) = get("--buckets") { let b: Vec<usize> = v.split(',').map(|x| x.parse().unwrap()).collect(); cfg.buckets = BucketCfg { flop_e: b[0], turn_e: b[1], river: b[2], ..cfg.buckets.clone() }; }
    assert!(!(cfg.mtt && cfg.rake_pct > 0.0), "tournaments have no rake");
    assert!(cfg.ante == 0.0 || get("--out").is_none(), "--ante (every seat) has no app format to export; the app's ante is --bb-ante");
    let mut opts = Opts::default();
    let nflops: usize = get("--flops").map(|v| v.parse().unwrap()).unwrap_or(25);
    if let Some(v) = get("--iters") { opts.iters = v.parse().unwrap(); }
    if let Some(v) = get("--runouts-per-flop") { opts.runouts = v.parse().unwrap(); }
    if let Some(v) = get("--eval") { opts.eval_per_flop = v.parse().unwrap(); }
    if let Some(v) = get("--seed") { opts.seed = v.parse().unwrap(); }
    if let Some(v) = get("--check") { opts.check_every = v.parse().unwrap(); }
    if let Some(v) = get("--dcfr") { let d: Vec<f64> = v.split(',').map(|x| x.parse().unwrap()).collect(); opts.alpha = d[0]; opts.beta = d[1]; opts.gamma = d[2]; }
    if has("--cfr-plus") { opts.floor = true; }
    if has("--range-blind") { opts.range_weight = false; }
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
    println!("spot {spot}: {}bb {} {}{}, {} opens {}bb{}, 3-bet x{} in position / x{} out, 4-bet x{} / x{}; {} decision nodes, {} flop leaves, {} preflop + {} x {} postflop infosets",
        cfg.depth, if cfg.n == 2 { "heads-up".to_string() } else { format!("{}-max", cfg.n) }, cfg.format(),
        if cfg.rake_pct > 0.0 { format!(", rake {}% cap {}bb", 100.0 * cfg.rake_pct, cfg.rake_cap) } else { String::new() },
        cfg.pos(cfg.opener), cfg.open_size(), if cfg.limp && cfg.opener == cfg.sb() { " (or limps)" } else { "" },
        cfg.three_ip, cfg.three_oop, cfg.four_ip, cfg.four_oop, decisions, deals, tree.n_pre, fd.len(), tree.n_post);
    println!("flops: {} of the 1,755 canonical flops; buckets flop {} turn {} river {}; precompute {:.1}s", fd.len(), cfg.buckets.n(1), cfg.buckets.n(2), cfg.buckets.n(3), t_pre);
    if !fd.is_empty() { println!("flop weights calibrated to the exact all-in equities: class equity error mean {:.2} / worst {:.2} points, was {:.2} / {:.2}", 100.0 * cal1[0], 100.0 * cal1[1], 100.0 * cal0[0], 100.0 * cal0[1]); }
    println!("CFR: DCFR alpha {} beta {} gamma {}{}, {} runout(s) per flop per iteration", opts.alpha, if opts.floor { "-inf (CFR+ floor)".to_string() } else { opts.beta.to_string() }, opts.gamma, "", opts.runouts);

    if range_buckets && !fd.is_empty() {
        // pilot: a short solve on the uniform buckets gives each pot type's ranges; turn and river buckets are rebuilt
        // against them, and the real solve starts from scratch
        let tp = Instant::now();
        let rr = {
            let mut p = Solver::new(&tree, &fd, &eq, Opts { iters: pilot_iters, check_every: 0, ..opts.clone() });
            for _ in 0..pilot_iters { p.iterate(); }
            p.ref_ranges()
        };
        preflop_solver::buckets::rebucket_all(&mut fd, &rr, &cfg.buckets);
        let t_pilot = tp.elapsed().as_secs_f64();
        let share = |w: &[f64]| { let m = w.iter().cloned().fold(0.0, f64::max); 100.0 * w.iter().map(|x| x / m).sum::<f64>() / w.len() as f64 };
        println!("range-aware buckets: pilot {pilot_iters} iterations and rebucketing in {t_pilot:.1}s; reference ranges (effective share of combos) single-raised {:.0}% / {:.0}%, 3-bet {:.0}% / {:.0}%",
            share(&rr.w[0][0]), share(&rr.w[0][1]), share(&rr.w[1][0]), share(&rr.w[1][1]));
    }
    let mut s = Solver::new(&tree, &fd, &eq, opts.clone());
    let t1 = Instant::now();
    let m = s.run();
    let t_solve = t1.elapsed().as_secs_f64();
    let est = fd.iter().map(|d| d.bytes()).sum::<usize>() + tree.n_pre * 16 + fd.len() * tree.n_post * 8;
    let t_train = t_solve - s.measure_s;
    println!("solve: {} iterations x {} flops x {} runouts in {:.1}s, of which training {:.1}s ({:.2} iterations/s, {:.0} runouts/s, {} threads) and measuring {:.1}s",
        opts.iters, fd.len(), opts.runouts, t_solve, t_train, opts.iters as f64 / t_train, (opts.iters * fd.len().max(1) * opts.runouts) as f64 / t_train,
        rayon::current_num_threads(), s.measure_s);
    println!("memory: estimate {:.0} MB (postflop tables {:.0} MB); peak RSS {}", est as f64 / 1048576.0, (fd.len() * tree.n_post * 8) as f64 / 1048576.0,
        peak_rss_mb().map(|x| format!("{x:.0} MB")).unwrap_or_else(|| "n/a on this OS".into()));
    for (it, e, h) in &s.history { println!("convergence: iteration {it:>6} exploitability {:.1} mbb/hand in-sample, {:.1} held out", 1000.0 * e, 1000.0 * h); }
    if opts.full_br {
        println!("exploitability against a full-information best response (abstraction error included): {:.4} bb/hand", m.expl_full);
        let per: Vec<String> = tree.seats_in_play().iter().map(|&p| format!("{} {:+.4} (in-abstraction {:+.4})", cfg.pos(p as usize), m.br_full[p as usize] - m.v[p as usize], m.br[p as usize] - m.v[p as usize])).collect();
        println!("best-response gain by seat (bb/hand): {}", per.join(", "));
    }
    let vals: Vec<String> = m.v.iter().enumerate().map(|(p, v)| format!("{} {:+.4}", cfg.pos(p), v)).collect();
    println!("values (bb/hand): {}, expected rake {:.4}, sum + rake {:+.2e}", vals.join(", "), m.rake, m.v.iter().sum::<f64>() + m.rake);
    let outs = export::nodes(&s);
    let keys = ["AA", "KK", "AKs", "A5s", "JTs", "Q9s", "72o"];
    for o in &outs {
        let (mut sh, mut w) = ([0.0; 3], 0.0);
        for c in 0..NCL { let n = class_size(c) as f64; for a in 0..3 { sh[a] += n * o.strat[c][a]; } w += n; }
        let r = s.reach_shares(o.id);
        let how = o.sz.map(|x| format!("raise to {x}bb")).unwrap_or_else(|| if o.jam { "raise = all-in".into() } else { "no raise".into() });
        if o.sit == "rfi" {
            println!("{} {} ({how}): fold {:.1}% call/limp {:.1}% raise {:.1}%", o.pos, o.sit, 100.0 * sh[0] / w, 100.0 * sh[1] / w, 100.0 * sh[2] / w);
        } else {
            println!("{} {} ({how}): reach-weighted fold {:.1}% call {:.1}% raise {:.1}%  (unweighted over all hands: {:.1}/{:.1}/{:.1})", o.pos, o.sit,
                100.0 * r[0], 100.0 * r[1], 100.0 * r[2], 100.0 * sh[0] / w, 100.0 * sh[1] / w, 100.0 * sh[2] / w);
        }
        for k in keys {
            let c = parse_class(k).unwrap();
            println!("   {:<4} f/c/r {:>5.1}% {:>5.1}% {:>5.1}%   EV call {:+.3} raise {:+.3}", k, 100.0 * o.strat[c][0], 100.0 * o.strat[c][1], 100.0 * o.strat[c][2], o.ev[c][1], o.ev[c][2]);
        }
    }
    if let Some(out) = get("--out") {
        let meta = vec![("generator", "tools/preflop_solver".to_string()), ("spot", spot.clone()), ("flops", fd.len().to_string()), ("iters", opts.iters.to_string()),
            ("runouts_per_flop", opts.runouts.to_string()), ("seed", opts.seed.to_string()), ("solve_s", format!("{t_solve:.1}"))];
        std::fs::write(&out, export::to_json(&s, &outs, &m, &meta)).expect("write --out");
        println!("wrote {} nodes to {out}", outs.len());
    }
}
