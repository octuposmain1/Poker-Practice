# preflop_solver

Clean-room heads-up preflop solver for the trainer's preflop charts (Accuracy Phase 4B). It writes v2 chart nodes that
`tools/build_preflop_table.js --import` accepts. It does not touch `public/js/preflop_data.js`; Phase 4C ships charts.

```
cargo build --release
./target/release/preflop_solver --spot hu_40bb --flops 25 --iters 2000 --check 500 --out tmp_hu40.json
node check_export.js tmp_hu40.json      # validate, import into a temporary table copy, check the app's grading binds
cargo test --release
```

## How it works

- **Preflop:** exact heads-up tree over the 169 classes (button = small blind). Its sizes are the app's own preflop
  buttons (`heroOptions` in `public/js/evaluate.js`, ADR-008): open 2.5bb deep (2.2bb at 25bb or less, 2bb at 12bb
  or less), 3-bet 4x, 4-bet 2.2x, then all-in. The button can limp; the big blind can then raise to 4bb.
- **Postflop (abstracted):** the big blind acts first. Bets of 33% and 75% on the flop, 75% on the turn and river,
  plus the all-in. Raises are 3x the bet, then the all-in. Hands are grouped into buckets of expected strength against
  a random hand (flop and turn: 8 levels x a draw flag; river: 10 levels).
- **Flops:** a deterministic subset of the 1,755 distinct flops, stratified by suits, pairing and high card. Its
  weights are fitted so each rank shows up as often as on a random flop, and so checked-down flops pay every class its
  exact all-in equity. Without the fit, low connected hands were mispriced by up to 6 equity points.
- **Solver:** discounted CFR (α 1.5, β 0, γ 2) on 1,326-combo range vectors. Each iteration samples 8 boards. Results
  are seeded and the same on any thread count.
- **All-in preflop:** this repository's exact class-vs-class equities (`docs/accuracy/exact_preflop_equity.json`).
- **EVs:** big blinds relative to folding (fold = 0.00), as `evaluate.js` and `pushfold_cfr.js` use them.
- **Convergence:** exploitability in the abstract game, against a best response limited to the same infosets.
  `--full-br` also measures it against a best response that sees its exact cards. That figure includes the
  abstraction's own error and is much larger.

## Known limits

At 40bb the button plays about 94% of hands (fold 6%). Real heads-up solutions fold roughly 12–20%. The coarse
postflop abstraction lets weak hands realize too much equity in position. The likely fixes are finer turn and river
sizes and buckets that see the opponent's range.
