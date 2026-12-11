# preflop_solver

Clean-room preflop solver for the trainer's preflop charts (Accuracy Phases 4B, 4C-1 and 4C-2): heads-up, and 6-max
and 9-max spots with two players to a pot (ADR-002), for cash games and for tournaments with a big-blind ante. It writes v2 chart nodes that
`tools/build_preflop_table.js --import` accepts. It does not touch `public/js/preflop_data.js`; Phase 4C ships charts.

```
cargo build --release
./target/release/preflop_solver --spot hu_40bb --flops 25 --iters 2000 --check 500 --out tmp_hu40.json
./target/release/preflop_solver --spot 6m_rfi_CO --depth 100 --rake 0.05,3 --out tmp_6m_co.json
./target/release/preflop_solver --spot 9m_rfi_HJ --depth 100 --rake 0.05,3 --out tmp_9m_hj.json
./target/release/preflop_solver --spot 6m_rfi_CO --depth 40 --mtt --bb-ante --out tmp_6m_mtt.json
node check_export.js tmp_hu40.json      # validate, import into a temporary table copy, check the app's grading binds
cargo test --release
```

## How it works

- **Preflop:** exact tree over the 169 classes. Heads-up the button (small blind) opens, limps or folds. At 6-max
  (`--spot 6m_rfi_UTG|HJ|CO|BTN|SB`) and 9-max (`--spot 9m_rfi_UTG|UTG+1|MP|LJ|HJ|CO|BTN|SB`, seats as `PT.POS[9]`)
  one seat opens and each seat behind it folds, calls or 3-bets; the first to call or
  3-bet plays the opener heads-up and the rest fold, leaving their blinds in the pot. Only a small-blind opener can limp
  (`--no-limp` / `--limp` change that). Sizes are the app's own preflop buttons (`heroOptions` in
  `public/js/evaluate.js`, ADR-008): open 2.5bb deep (6-max small blind 3bb; 2.2bb at 25bb or less, 2bb at 12bb or
  less), 3-bet 3x in position and 4x out of position, 4-bet 2.2x in position and 2.6x out of position, then all-in.
  After a limp the big blind can raise to 4bb.
- **Postflop (abstracted):** the out-of-position player acts first (heads-up the big blind; at 6-max the small blind,
  then the big blind, then the earliest seat). Bets of 33% and 75% on the flop, 75% on the turn and river,
  plus the all-in. Raises are 3x the bet, then the all-in. Hands are grouped into buckets of expected strength against
  a random hand (flop and turn: 8 levels x a draw flag; river: 10 levels).
- **Flops:** a deterministic subset of the 1,755 distinct flops, stratified by suits, pairing and high card. Its
  weights are fitted so each rank shows up as often as on a random flop, and so checked-down flops pay every class its
  exact all-in equity. Every flop keeps at least a quarter of an equal share (`buckets::FLOOR`), so none is
  solved for nothing and small subsets stay finite. Without the fit, low connected hands were mispriced by up to 6 equity points.
- **Range-aware buckets (`--range-buckets`, off by default; Phase 4C-2b):** a pilot solve (`--pilot N`, default 150
  iterations) gives each pot type's ranges (single-raised or limped; 3-bet or more) for the opener and the other
  player. Flop, turn and river buckets are then rebuilt per pot type and actor: strength against the opponent's range,
  in quantiles weighted by the actor's own range, and on the flop and turn split by potential (the spread of that
  strength over the next card). The real solve starts from scratch on them. It costs about 100s and little memory, and
  it did not move the big blind's defense (see Known limits).
- **Solver:** discounted CFR (α 1.5, β 0.5, γ 2; `--dcfr`, `--cfr-plus`) on 1,326-combo range vectors. Every flop of
  the subset has its own postflop strategy (f32 tables; preflop f64), and every iteration plays every flop, in parallel,
  with `--runouts-per-flop` seeded turn and river cards (default 1). Results are seeded and the same on any thread count.
- **More than two seats:** a seat that is not in the current pot acts from a uniform range, and its action
  probabilities (with card removal against the opener's hand) scale the opener's reach. The game is exactly zero-sum
  over all seats preflop; after a flop the dead blinds are paid on sampled runouts, so there the sum is zero up to
  that sampling (about 0.001bb).
- **Formats:** cash by default (`--rake pct,cap` in bb, no rake before a flop). `--mtt --bb-ante` is the app's
  `mtt+ante` format: the big blind posts a 1bb ante into a dead pot (`createHand` in `game.js`), so its stack is 1bb
  shorter, and a two-player pot plays to the shorter of the two stacks. Each node exports that effective depth (the
  app's `effStack`), and the meta records `table_depth`. `--ante` (every seat) is for experiments only and cannot be
  exported.
- **All-in preflop:** this repository's exact class-vs-class equities (`docs/accuracy/exact_preflop_equity.json`).
- **EVs:** big blinds relative to folding (fold = 0.00), as `evaluate.js` and `pushfold_cfr.js` use them. The summary
  prints non-root nodes reach-weighted (how often each hand gets there), with the unweighted share alongside.
- **Convergence:** exploitability in the abstract game, against a best response limited to the same infosets (one
  action per class preflop, per flop, node and bucket postflop), measured on `--eval` runouts per flop (default 64;
  fewer runouts let the best response fit their noise and overstate it).
  `--full-br` also measures it against a best response that sees its exact cards. That figure includes the
  abstraction's own error and is much larger.

## Known limits

- The out-of-position defender realizes too little after the flop. 6-max CO 100bb with a 5% / 3bb rake: the big blind
  defends about 21% against the 2.5bb open (real solutions: roughly 38–48%); unraked heads-up 40bb the button still
  plays about 96%. Phase 4C-2 traced it to turn and river play in the bucket abstraction: the same spot defends 91%
  with no postflop betting, 36% with betting on the flop only, 23% with flop and turn, 20–22% with every street.
  Payoffs are exact (a checked-down leaf pays each hand its equity), and none of these moved it: more bet sizes,
  finer buckets (32/32/20, or 60 river buckets), no raises, no postflop all-in, 40bb stacks, 2000 iterations, 4
  runouts per flop, regrets weighted by own reach (now the default; `--range-blind` turns it off), or turn
  strategies keyed by the turn card. Phase 4C-2b's range- and potential-aware buckets (`--range-buckets`) lowered
  the in-abstraction exploitability but left the big blind at about 20%. Tournament charts with the big-blind ante are less affected (6-max CO 40bb
  `mtt+ante`: the big blind defends about 61%).
- The in-sample exploitability (the `--check` figure) is mostly the best response fitting the noise of its sample
  runouts, so it flattens. The held-out figure, fitted on half the runouts and scored on the other half, shows the
  trend. `--full-br` is the abstraction's total error.
- 6-max and 9-max pots are two-player only (ADR-002): no cold-call or squeeze lines. At 9-max that leaves out most
  real multiway pots, so those charts are the two-player approximation.
