//! flop_ref: the exact solve of one heads-up flop spot (or a turn or river spot), for tests/t_accuracy.js section 9.
//!
//! Usage: flop_ref SPOT_FILE
//!
//! SPOT_FILE holds one setting per line, a key, a tab and the value:
//!   board       the flop's three cards, as 4 · rank + suit (rank 0 = deuce); a fourth and fifth start on the turn or river
//!   pot         chips in the pot as the flop starts
//!   stack       the effective stack behind as the flop starts
//!   flop_bet, flop_raise, turn_bet, turn_raise, river_bet, river_raise
//!               bet and raise sizes in postflop-solver's syntax (e.g. "33%, 75%, 150%" and "2.5x"), both players
//!   allin       add_allin_threshold (add an all-in when the biggest bet is at most this many pots; 0: never)
//!   line        the flop's actions before the hero's decision (X check, C call, F fold, B<to> bet, R<to> raise,
//!               A<to> all-in; amounts are chips put in on the flop, the app's "to")
//!   options     the hero's options at that decision, in the same notation; the ones the tree lacks are added
//!   target      the exploitability to stop at, as a fraction of the flop-start pot
//!   max_iter    the most iterations
//!   compress    0: 32-bit storage, 1: 16-bit, 2: 16-bit only when 32-bit would need more than max_bytes
//!   threads     the thread pool's size
//!   max_bytes   the most memory the game may take (default 24e9); the tool stops before allocating more
//!   force       1: remove every other action along the line, so the line is the only way to the decision (default 0)
//!   range_oop, range_ip
//!               1326 weights in postflop-solver's order (2d2c, 2h2c, ..., AsAh)
//!
//! Output, one record per line: "memory <bytes 32-bit> <bytes 16-bit>", "solve <iterations> <exploitability in
//! chips> <ms> <storage bits, 32 or 16>", "player <0 OOP | 1 IP>", "share <how much of the opponent's range takes the
//! line to the decision in the solve, by weight, 0 to 1>", "actions <the hero's options, in order>", "reach <player>
//! <card> <card> <weight> ..." for both players (each hand that reaches the decision), then for every
//! hand the hero can hold "hand <card> <card> <weight> <EV of each option> <frequency of each option>". The EVs are chips: what the
//! hand gets back from the pot less what it still puts in from the decision on (folding = 0), the app's convention.
use postflop_solver::*;
use std::time::Instant;

fn parse_action(s: &str) -> Result<Action, String> {
    let (k, rest) = s.split_at(1);
    let amt = || rest.parse::<i32>().map_err(|e| format!("bad amount in {s}: {e}"));
    Ok(match k {
        "X" => Action::Check,
        "C" => Action::Call,
        "F" => Action::Fold,
        "B" => Action::Bet(amt()?),
        "R" => Action::Raise(amt()?),
        "A" => Action::AllIn(amt()?),
        _ => return Err(format!("unknown action {s}")),
    })
}
fn action_str(a: &Action) -> String {
    match a {
        Action::Check => "X".into(),
        Action::Call => "C".into(),
        Action::Fold => "F".into(),
        Action::Bet(x) => format!("B{x}"),
        Action::Raise(x) => format!("R{x}"),
        Action::AllIn(x) => format!("A{x}"),
        _ => "?".into(),
    }
}
fn same_amount(a: &Action, b: &Action) -> bool {
    let amt = |x: &Action| match x { Action::Bet(v) | Action::Raise(v) | Action::AllIn(v) => Some(*v), _ => None };
    match (amt(a), amt(b)) { (Some(x), Some(y)) => x == y, (None, None) => a == b, _ => false }
}

fn main() -> Result<(), String> {
    let path = std::env::args().nth(1).ok_or("usage: flop_ref SPOT_FILE")?;
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
    let get = |k: &str| -> Result<String, String> {
        text.lines().find_map(|l| l.strip_prefix(k).and_then(|r| r.strip_prefix('\t'))).map(|s| s.trim().to_string()).ok_or(format!("missing {k}"))
    };
    let num = |k: &str| -> Result<f64, String> { get(k)?.parse::<f64>().map_err(|e| format!("{k}: {e}")) };
    let board: Vec<u8> = get("board")?.split_whitespace().map(|x| x.parse::<u8>().map_err(|e| e.to_string())).collect::<Result<_, _>>()?;
    if board.len() < 3 || board.len() > 5 { return Err("board: three to five cards".into()); }
    let range = |k: &str| -> Result<Range, String> {
        let w: Vec<f32> = get(k)?.split_whitespace().map(|x| x.parse::<f32>().map_err(|e| e.to_string())).collect::<Result<_, _>>()?;
        Range::from_raw_data(&w)
    };
    let sizes = |b: &str, r: &str| -> Result<BetSizeOptions, String> { BetSizeOptions::try_from((get(b)?.as_str(), get(r)?.as_str())) };
    let (fs, ts, rs) = (sizes("flop_bet", "flop_raise")?, sizes("turn_bet", "turn_raise")?, sizes("river_bet", "river_raise")?);
    let pot = num("pot")? as i32;
    // a fourth or fifth card starts the game on the turn or the river (tests/t_accuracy.js checks the tool against the
    // app's own exact turn solver that way)
    let card_config = CardConfig {
        range: [range("range_oop")?, range("range_ip")?],
        flop: [board[0], board[1], board[2]],
        turn: *board.get(3).unwrap_or(&NOT_DEALT),
        river: *board.get(4).unwrap_or(&NOT_DEALT),
    };
    let tree_config = TreeConfig {
        initial_state: match board.len() { 3 => BoardState::Flop, 4 => BoardState::Turn, _ => BoardState::River },
        starting_pot: pot,
        effective_stack: num("stack")? as i32,
        rake_rate: 0.0,
        rake_cap: 0.0,
        flop_bet_sizes: [fs.clone(), fs],
        turn_bet_sizes: [ts.clone(), ts],
        river_bet_sizes: [rs.clone(), rs],
        turn_donk_sizes: None,
        river_donk_sizes: None,
        add_allin_threshold: num("allin")?,
        force_allin_threshold: 0.15,
        merging_threshold: 0.1,
    };
    let mut tree = ActionTree::new(tree_config)?;
    // the line to the hero's decision, adding any size the tree lacks (an opponent's actual bet), then the hero's options
    let line: Vec<Action> = get("line").unwrap_or_default().split_whitespace().map(parse_action).collect::<Result<_, _>>()?;
    // force 1: the line is the only way to the decision (every other action along it removed), so a solve from ranges
    // that already reach the decision (the reach printed by an earlier solve) spends all its effort there
    let force = num("force").unwrap_or(0.0) as i32 == 1;
    for a in &line {
        if !tree.available_actions().iter().any(|x| same_amount(x, a)) { tree.add_action(*a)?; }
        let x = *tree.available_actions().iter().find(|x| same_amount(x, a)).ok_or("added action not found")?;
        if force { for y in tree.available_actions().to_vec() { if y != x { tree.remove_action(y)?; } } }
        tree.play(x)?;
    }
    let options: Vec<Action> = get("options")?.split_whitespace().map(parse_action).collect::<Result<_, _>>()?;
    for a in &options {
        if !tree.available_actions().iter().any(|x| same_amount(x, a)) { tree.add_action(*a)?; }
    }
    let played: Vec<Action> = tree.history().to_vec();
    tree.back_to_root();
    let mut game = PostFlopGame::with_config(card_config, tree)?;
    let (m32, m16) = game.memory_usage();
    println!("memory {m32} {m16}");
    // compress: 0 32-bit storage, 1 16-bit, 2 16-bit only when the 32-bit game would need more than max_bytes
    let limit = num("max_bytes").unwrap_or(24e9) as u64;
    let compress = match num("compress")? as i32 { 0 => false, 1 => true, _ => m32 > limit };
    if (if compress { m16 } else { m32 }) > limit { return Err(format!("the game needs {} bytes, more than max_bytes {limit}", if compress { m16 } else { m32 })); }
    game.allocate_memory(compress);
    let threads = num("threads")? as usize;
    let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build().map_err(|e| e.to_string())?;
    let target = num("target")? as f32 * pot as f32;
    let max_iter = num("max_iter")? as u32;
    let t0 = Instant::now();
    let (iters, expl) = pool.install(|| {
        let mut expl = f32::INFINITY;
        let mut t = 0;
        while t < max_iter {
            solve_step(&game, t);
            t += 1;
            if t % 10 == 0 { expl = compute_exploitability(&game); if expl <= target { break; } }
        }
        if t % 10 != 0 { expl = compute_exploitability(&game); }
        finalize(&mut game);
        (t, expl)
    });
    println!("solve {iters} {expl} {} {}", t0.elapsed().as_millis(), if compress { 16 } else { 32 });
    // to the hero's decision
    game.back_to_root();
    let root: Vec<f32> = (0..2).map(|q| game.weights(q).iter().sum::<f32>()).collect();
    for a in &played {
        let acts = game.available_actions();
        let i = acts.iter().position(|x| same_amount(x, a)).ok_or(format!("line action {} not in the game", action_str(a)))?;
        game.play(i);
    }
    game.cache_normalized_weights();
    let p = game.current_player();
    let acts = game.available_actions();
    println!("player {p}");
    // the opponent's reach at the decision against its range at the root (the weights ignore card removal)
    println!("share {}", if root[p ^ 1] > 0.0 { game.weights(p ^ 1).iter().sum::<f32>() / root[p ^ 1] } else { 0.0 });
    println!("actions {}", acts.iter().map(action_str).collect::<Vec<_>>().join(" "));
    // both players' reach at the decision: initial weight times the probability of the line's own actions
    for q in 0..2 {
        let r: Vec<String> = game.private_cards(q).iter().zip(game.weights(q)).filter(|(_, &w)| w > 0.0).map(|((c1, c2), w)| format!("{c1} {c2} {w:e}")).collect();
        println!("reach {q} {}", r.join(" "));
    }
    let ev = game.expected_values_detail(p);
    let st = game.strategy();
    let hands = game.private_cards(p).to_vec();
    let w = game.normalized_weights(p).to_vec();
    let n = hands.len();
    for (i, (c1, c2)) in hands.iter().enumerate() {
        let evs: Vec<String> = (0..acts.len()).map(|j| format!("{:.4}", ev[j * n + i])).collect();
        let fr: Vec<String> = (0..acts.len()).map(|j| format!("{:.5}", st[j * n + i])).collect();
        println!("hand {c1} {c2} {:.6} {} {}", w[i], evs.join(" "), fr.join(" "));
    }
    Ok(())
}
