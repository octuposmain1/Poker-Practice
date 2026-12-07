# Phase 5: the WebAssembly solver

Commands:

```
node tests/t_wasm.js              # the Phase 5 checks (sections 1–6; --json FILE writes the measurements)
node tests/t_cfr.js               # the Phase 3 solver checks; §2 now times the river target in WebAssembly
node tests/t_street.js            # the Phase 4 checks
node tests/t_sanity.js            # the Phase 1 sweep (also runs t_runs, t_post, t_stress, assert_p3/p4/p6)
node tests/t_phase2.js            # hosting, storage, worker, coach, page
cd solver-wasm && cargo test --release && cargo test --release --features threads
```

**Results:**
- **t_wasm:** 18 passed, 0 failed.
- **t_cfr:** 63 passed, 0 failed, 1 known: the river 60 ms target on the deepest chip-EV rivers, accepted by your
  decision (below). `--strict` counts it as a failure.
- **t_street:** 36 passed, 0 failed.
- **t_sanity:** 109 passed, 0 failed.
- **t_phase2:** 80 passed, 0 failed.
- **cargo test:** 6 unit tests and 8 native checks single-threaded; 6 and 10 with the `threads` feature. All pass.

The full outputs are in [t_wasm.txt](t_wasm.txt) (and [t_wasm.json](t_wasm.json)), [t_cfr.txt](t_cfr.txt) (and
[t_cfr.json](t_cfr.json)), [t_street.txt](t_street.txt), [t_sanity.txt](t_sanity.txt), [t_phase2.txt](t_phase2.txt)
and [cargo_test.txt](cargo_test.txt).

## Report

### JS vs. WASM EV parity (|ΔEV| < 0.02bb)

| Comparison | Spots | Result |
|---|---|---|
| River, same iterations (1 and 8) | 9 real rivers (6 chip EV, 3 ICM) | Every hand's action values at the hero's node: max \|ΔEV\| **0.0106bb**. Exploitability within 6.6e-5 relative, strategies within 1.7e-3 |
| River, each solved to 0.2% pot | the same 9 | Range value at the hero's node: max \|Δ\| **0.0035bb**. The JS reference re-measures the WebAssembly strategies' exploitability within 4.4e-5 of the solver's own figure |
| Turn (exact, every river card), 1 iteration | 3 real turns (2 chip EV, 1 ICM), 1,128 combos, 240–396 nodes | Every hand that reaches the hero's node, every action: max \|ΔEV\| **0.0001bb**. Exploitability within 6.1e-7 relative |
| Turn, 3 and 8 iterations | the same 3 | Exploitability within 4.3e-4 and 3.1e-3 relative (hand by hand: see below) |
| Turn, each solved to 0.2% pot | narrow chip-EV spot, ICM spot, real 2-handed spot with the shipped trees | Range value at the hero's node: max \|Δ\| **0.0027bb** |
| Suit isomorphism (turn) | #52001: 35 river cards solved instead of 48 | After 1 iteration every hand within 0.0000bb, exploitability within 1.2e-9 relative |

The turn's reference is `tests/lib/flat_cfr.js`: a separate plain-JavaScript DCFR in f64 on the same flat game, with one
river subtree per card (no suit symmetry), terminal values by inclusion–exclusion, and the same schedule and
exploitability as `river_cfr.js`. The river's reference is `river_cfr.js` itself.

**Per hand, the parity holds at the first iteration and for range values at convergence.** In between, the two
solvers' trajectories separate hand by hand, while the exploitability stays together:

- From the second iteration on, regret matching decides each hand's strategy. Some regrets sit on exact ties between
  actions: two lines worth exactly the same against the opponent's current strategy. f32 rounding breaks a tie one way
  and f64 another, and regret matching then plays an action in one solve and not in the other.
- The measured spread is the solvers' own, not a bug. After 3 iterations on #52001:
  - WebAssembly against the reference: max \|ΔEV\| 0.17bb.
  - The same WebAssembly solver against itself, summing in a different order (suit symmetry on and off): 0.19bb.
  - The reference against itself, with only its regrets stored in f32: 0.058bb.
- Converged solutions are different ε-equilibria. Range values agree to 0.0035bb, but one hand's value for an action
  both solutions play can differ by up to 0.23bb (river) or 0.24bb (turn). Each stays within its own solve's
  exploitability bound (t_cfr §2 checks that bound at the hero's node, for the JS river solver).
- Hands with weight 0 in a player's range never reach the node, so they have no strategy sums below it. They play
  regret matching on their current regrets, ties included, from the first iteration on. t_wasm shows their numbers
  separately and does not bound them. The app's own hand is always kept in the solve. If the range tracker gives it
  weight 0, its values come from that path, in JavaScript as in WebAssembly.

### Exact turn solve: timing and exploitability

Every combo of both ranges (1,128), the turn tree of `PT.WASM_TURN_TREES` (33% and 75% bets, 2.5x raises, all-in,
2 raises) plus the hero's option sizes, every river card, and a river tree with a 75% bet and all-in. The solve is
compiled, tested and available as `PT.wasmTurn`. Each solve is run to 0.2% pot.

| Spot | Nodes (turn tree + one river tree) | River cards | Iterations | Exploitability | pkg-st, Node | pkg-mt, 6 threads, Chrome | Memory |
|---|---|---|---|---|---|---|---|
| #52006 4-handed ICM (short stacks) | 36 | 48 | 50 | 0.056% pot | 0.48 s | 0.22 s | 23–25 MB |
| #52004 4-handed ICM | 240 | 48 | 125 | 0.189% pot | 8.3 s | 3.1 s | 202–205 MB |
| #52000 2-handed cash | 240 | 48 | 125 | 0.171% pot | 8.7 s | 2.0 s | 202–205 MB |

The threaded build gives the same iterations and exploitability, bit for bit (`threads_give_identical_results`).

**The app still grades turns with the Phase 4 one-street solver.** An exact turn solve takes seconds, while a grade has
about 100 ms. `PT.wasmTurn` is ready for a slower "deep analysis" view, if you want one.

### The river target: < 0.2% pot in < 60 ms — not fully met, accepted as known

Each river decision of t_cfr §2 is solved to 0.2% pot. Times include the solver's setup and its exploitability checks.

| Spots | pkg-st, Node (t_cfr §2) | pkg-mt, 6 threads, Chrome | JS (`river_cfr.js`), Node |
|---|---|---|---|
| Chip EV, heads-up rivers (12) | **7–9 / 12** under 60 ms over five runs; median 47–52 ms. Always over: #31008 142–166 ms, #31002 79–93 ms. Either side: #31005 53–80 ms, #31007 34–63 ms, #31010 59–64 ms | **8 / 12** under 60 ms. Over: #31002 98 ms, #31008 91 ms, #31005 68 ms, #31004 66 ms | 3 / 12; median 273 ms, max 1,015 ms |
| ICM, 4-handed bubble (8) | 8 / 8, max 9 ms | 8 / 8, max 19 ms | 8 / 8, max 43 ms |

- **What misses:** deep chip-EV rivers with 99–123 tree nodes and up to 1,081 live combos. They need 125–250
  iterations at 0.4–0.6 ms each, single-threaded.
- **The ICM rivers** and the shallower chip-EV ones are fast: 1–59 ms.
- **Compared with JS:** one WebAssembly iteration is about 4 times faster than one in JS (median over the t_wasm §3
  spots). The 3 chip-EV rivers that JS solved within 60 ms are now 7–9 (single-threaded).
- **Threads help less than the core count suggests.** On #31008 the 250 iterations take:

  | Threads | 1 | 2 | 4 | 6 |
  |---|---|---|---|---|
  | Native (the same Rust code) | 114 ms | 75 ms | 57 ms | 55 ms |
  | pkg-mt in Chrome | 179 ms | 145 ms | 159 ms | 91 ms |

  - The value-and-update sweep stops scaling at about 31 ms natively. The team's members wait on each other at the
    barriers, 11–13 ms each in a 6-thread run. This laptop's CPU mixes performance and efficiency cores, and the
    slowest member sets the pace.
  - The browser figures come from Chrome inside the Claude app, which Windows may have scheduled as a background
    window. They vary between runs by about ±30%. For your own browser, run `await ptBench()` from
    `tools/bench_browser.js` in the console of the running app.
- **In the app** the river grade keeps its 120 ms budget (`RIVER_BUDGET`). Within that budget the WebAssembly solver
  reaches 0.2% pot on 19 of 20 spots single-threaded (all but #31008) and on 20 of 20 with pkg-mt in Chrome. JS
  reached it on 12 of 20. The badge shows the exploitability reached and "WebAssembly" (with "(threads)" for pkg-mt).
- **Run-to-run spread:** single-threaded times on the deep spots vary by about ±25% between runs on this laptop
  (#31008: 102–166 ms counting the native-bench dumps). Over five runs of t_cfr §2, 7 to 9 of the 12 chip-EV spots
  were under 60 ms. The ICM spots always were.

**Decision: accepted as a known item.** t_cfr §2 prints the target as KNOWN with its numbers and lists it at the
end. `--strict` counts it as a failure. A real check keeps the known item from quietly getting worse: every deep
river solve must run in WebAssembly and reach 0.2% pot within 250 ms (the worst run so far took 166 ms).

Options left for later:
- **Shrink the tree at the hero's node** (Phase 3's option 3): keep the spec's 33/75/150%/all-in plus the size
  chosen, instead of every size button. That roughly halves the deep spots' trees and their time.
- **Spend more on speed:**
  - Hand ranges per team member sized to each core's speed, so efficiency cores stop holding the team.
  - One pass over memory for the regret update and the terminal values.
  - Estimated 1.3–1.6x on the worst spot (not measured).

## What shipped

### `solver-wasm/`: the Rust crate

| File | What it holds |
|---|---|
| `src/game.rs` | The flat input (nodes, kids, payoffs, cards, weights, board), validated. Regions: the root street, then one river subtree per chance node |
| `src/iso.rs` | Exact suit isomorphism of turn boards: river cards that a suit permutation fixing the board and both ranges maps onto each other share one subtree. The mirrors' values are permuted copies |
| `src/eval.rs` | 7-card hand evaluator (a port of `evalCards` in `core.js`, same scores) for the river scores of a turn game |
| `src/kernels.rs` | 4-wide kernels on wasm simd128 (natively on `[f32; 4]` lanes, same operations in the same order): regret matching, the fused DCFR update, average strategies, terminal masses by inclusion–exclusion, four kernels per pass |
| `src/store.rs` | Regrets and strategy sums: f32 (with the current strategy kept) or 16-bit (i16 regrets and u16 sums with a scale per node; a third of the memory) |
| `src/solver.rs` | DCFR (α 1.5, β 0, γ 3, strategy sums restarted on powers of 4, OOP's pass then IP's, as `river_cfr.js`), exploitability, node values, snapshots for keep-best |
| `src/team.rs` | The `threads` feature: one rayon broadcast per job. The members split hands and terminal batches, spin barriers separate the phases, and river subtrees are claimed one at a time. Chance nodes are reduced sequentially in card order, so results do not depend on the thread count |
| `src/lib.rs` | The wasm-bindgen API (`Solver`, `initThreadPool` in pkg-mt) |
| `tests/native.rs` | Clairvoyance against its analytic equilibrium, isomorphism lossless, river and turn convergence, 16-bit storage against f32, identical results with threads, node values |
| `build-wasm.sh`, `build-wasm.ps1` | Build `public/pkg-st` and `public/pkg-mt` (see the top-level README) |

### Bundles

- **`public/pkg-st`:** 215 KB of wasm, simd128. Loads anywhere WebAssembly SIMD does.
- **`public/pkg-mt`:** 346 KB of wasm, simd128 and threads. It imports a shared memory with a 1 GB maximum and
  starts a wasm-bindgen-rayon pool. It needs a cross-origin-isolated page with `SharedArrayBuffer`. Built with
  nightly Rust (std rebuilt with atomics).

### Loading and fallback (`public/js/wasm_solver.js`, `worker.js`, `solver.js`, `app.js`)

- The engine worker answers requests in JS immediately and loads WebAssembly in the background:
  `PT.wasmLoad({ base })`.
  - It tries pkg-mt when `self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined'`, then pkg-st.
  - If both fail, the JS solvers stay in use. The reasons are kept in `PT.wasmStatus().error`.
- Pool size: hardware threads − 2, at most 6.
- Once loaded, a 40-iteration river solve warms the code up. The worker then posts `{ type: 'wasm', status }`.
- `riverSolve` hands its DCFR loop to WebAssembly whenever a module is loaded and the spot is supported. Same tree,
  same stopping rules (target, clock, minimum iterations, keep-best), same exploitability. The averages come back
  into the same JS solution object, so everything downstream is unchanged. `spec.engine: 'js'` forces JS.
- The Phase 4 flop/turn solver passes its leaf hooks (`terminal`, `oppMass`) to `riverSolve`, so it keeps
  running in JS. Its leaves are JavaScript functions, called thousands of times per solve.
- `sol.engine` is `'js'`, `'wasm-st'` or `'wasm-mt'`. The grade badge says "WebAssembly" (with "(threads)").
  Settings' runtime line says "river solver in WebAssembly (6 threads, SIMD)", "(single thread, SIMD)", "solvers in
  JavaScript (WebAssembly unavailable)" or "solvers loading".
- Checked in Chrome on `node server.js`: the page is cross-origin isolated, the worker loads pkg-mt with 6 threads in
  about 0.5 s, and Settings shows the line above.

### Tests

- **`tests/t_wasm.js`** (new):
  1. Bundles, imports and fallback.
  2. River parity.
  3. River convergence, with the reference re-measuring the WebAssembly strategies.
  4. Turn parity.
  5. Turn convergence and timing.
  6. Determinism.
- **`tests/lib/flat_cfr.js`** (new): the independent f64 reference above. Its `f32` option stores its regrets in
  f32, as a diagnostic.
- **`tests/lib/spots.js`** (new): t_cfr's spot generator, shared.
- **`tools/bench_browser.js`** (new): the browser benchmark used above.

## Changes to existing suites (all disclosed)

- **t_cfr §2:** the 60 ms target, which Phase 3 deferred to this phase, now checks the WebAssembly solver (pkg-st,
  as Node runs it). It stays a KNOWN item by your decision after this phase. The JS solver's times stay in the output
  for comparison.
  - **New check:** every deep river solve ran in WebAssembly and reached 0.2% pot within 250 ms. It guards the known
    item.
  - **Renamed:** `deferred()` is now `knownGap()`, whose note names the decision.
  - **Fixed:** `--strict` given alone was read as the section list, so no section ran. It is taken out of the
    arguments first now.
  - **Unchanged:** `wasm_solver.js` is loaded into t_cfr's engine, but no module is in use outside that timing, so
    every other t_cfr check still runs the JS solvers.

## Corrections made along the way

- **A solver bug found by the native tests:** a river subtree that is a lone showdown (the river dealt after an
  all-in on the turn) read its average-strategy values from a row the walk never writes. That made turn-game node
  values, and the ICM exploitability of all-in turn spots, wrong. `ev_row` in `solver.rs` fixes it, and
  `turn_shoves_deal_the_river_to_a_showdown` tests it.
- **My first turn-parity check was wrong:** it bounded every hand's values at 3 iterations, and failed on the f32
  ties described above. It now bounds per-hand values at 1 iteration, the exploitability at 3 and 8, and range values
  at convergence. Its output shows the spreads next to each other.
- **My first turn-convergence check** ran both solvers for a fixed 150 iterations on #52000. At that point the
  reference was at 0.241% and WebAssembly at 0.119%. Both now stop on the same rule (0.2% pot, checked every 25
  iterations).
