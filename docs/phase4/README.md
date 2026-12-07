# Phase 4: one-street DCFR for heads-up flops and turns

Commands:

```
node tests/t_street.js            # the Phase 4 checks (sections 1–5; --json FILE writes the measurements)
node tests/t_sanity.js            # the Phase 1 sweep (also runs t_runs, t_post, t_stress, assert_p3/p4/p6)
node tests/t_cfr.js               # the Phase 3 solver checks
node tests/t_phase2.js            # hosting, storage, worker, coach, page
```

**Results:**
- **t_street:** 36 passed, 0 failed.
- **t_sanity:** 109 passed, 0 failed.
- **t_cfr:** 61 passed, 0 failed, 1 known. The known item is the river 60 ms target, deferred to Phase 5 by your decision.
- **t_phase2:** 80 passed, 0 failed.

The full outputs are in [t_street.txt](t_street.txt) (and [t_street.json](t_street.json)), [t_sanity.txt](t_sanity.txt), [t_cfr.txt](t_cfr.txt) (and [t_cfr.json](t_cfr.json)) and [t_phase2.txt](t_phase2.txt).

## What shipped

### `public/js/street_cfr.js`: the street solver

- **Scope:** a heads-up flop or turn decision in Equilibrium mode. It solves the current street's betting with DCFR, and a leaf evaluator stands in for the streets after it.
- **Solver:** the Phase 3 flat-arena `riverSolve`. Its only change is keep-best (below). Its hooks (`terminal`, `oppMass`, `sumPairs`) replace showdowns with leaf values.
  - Same tree as the river: check, 33%, 75%, 150% and all-in; raises of 2.5x and all-in; at most 3 raises.
  - At the hero's node the tree holds the hero's option sizes and any custom size.
  - Same DCFR schedule, exploitability check and stopping rules.
- **Entries:** each range is grouped into about 28 buckets per player.
  - First a polarity class from the board: strong value (hand strength ≥ 0.85), high-equity draw (potential ≥ 0.25 on the flop, ≥ 0.15 on the turn), bluff-catcher (strength ≥ 0.4), weak air (the rest).
  - Then equal-weight strength bands inside each class (6 / 6 / 9 / 7 bands for air / draw / catcher / value).
  - The hero's own combo rides along as one more entry at weight 1e-9 (a probe). It gets its own strategy and values from its exact equities and card removal without moving the equilibrium.
- **Card removal:** exact, through bucket-pair compatible fractions (F, and FH for the probe).
- **Budget** (`PT.STREET_BUDGET`): 100 ms for setup and solving together, at most 1,500 iterations, stop at 0.3% pot.
  - Floors of 50 iterations (25 for the style-locked solve), so a slow start still grades from a usable strategy.
  - 15 ms is kept for the style-locked solve against a station, nit or maniac (the vs. Table rows).

### The leaf interface

```
leaf.evalLeaf(oopReach, ipReach, pot, effBehind, board, outOOP, outIP)
```

- `oopReach`, `ipReach`: each entry's reach. `pot`: chips at the leaf. `effBehind`: the effective stack still behind.
- `outOOP` / `outIP`: each entry's counterfactual pot share in chips (Σ opponent reach × compatible fraction × share × pot). The solver asks for one side at a time, so the other is null.
- The solver turns shares into payoffs: chip EV, or ICM through the river solver's payoff function.
- `PT.streetDecision(G, h, asm, sizes, { leaf })` takes a leaf object or a factory `pre => leaf`. Nothing else in the solver changes when the leaf does.

### The default leaf (JavaScript)

- **Equities:** each bucket (and the probe) against each opponent bucket, with exact card removal.
  - Turn: every river card (48), exact. t_street checks it against brute force: worst gap about 1e-15.
  - Flop: a stratified sample of turn+river pairs in which every card appears equally often (98 runouts at `FLOP_WORK` = 100,000 evaluations). Seeded from the board, so it is deterministic and leaves the game's random stream alone.
  - **Accuracy tradeoff:** against full enumeration of all 1,176 turn+river pairs, the worst bucket-pair error is 0.0109 (t_street allows 0.02). The sample costs about 22 ms in Node. An earlier setting of 150,000 made the flop setup too slow for the 100 ms budget.
- **Realization:** polarity-aware, instead of one flat curve.
  - Each entry gets a factor ρ from its category against this opponent range and its position (`PT.STREET_RHO`):

    | Category | OOP | IP |
    |---|---|---|
    | strong value | 1.06 | 1.12 |
    | high-equity draw | 0.86 | 0.98 |
    | bluff-catcher | 0.84 | 0.96 |
    | weak air | 0.62 | 0.80 |

  - Scaling: ρ = 1 + (ρ₀ − 1) · λ · min(1, SPR/4), with λ = 1 on the flop (two streets left) and 0.6 on the turn. An all-in leaf (SPR 0) is pure equity.
  - A pair's pot share is eq·ρa / (eq·ρa + (1 − eq)·ρb). Equal factors give plain equity, and the two shares always sum to 1, so the game stays constant-sum.
- The factors are set by hand from poker reasoning, not fitted to solved data. A trained leaf (below) is the way to replace them.

### `public/js/cfvn_leaf.js`: the neural leaf contract

No model ships, so by default nothing here runs: `PT.CFVN.available()` is false and the solver keeps its own leaf.

- **Inputs** (float32, batch 1):
  - `boardFeatures` [1, 64]: cards one-hot (0–51), the street the leaf starts (52–54), suit counts / 5 (55–58), paired / trips / three-flush / four-flush flags (59–62), one reserved slot.
  - `pot` [1, 1] and `effStack` [1, 1], in big blinds.
  - `oopBuckets`, `ipBuckets` [1, 128]: each range over fixed buckets, summing to 1.
- **Outputs:** `oopCFV`, `ipCFV` [1, 128]: each bucket's expected pot share (0–1) against the other range, with both players at equilibrium on later streets.
- **Fixed buckets:** `32 · class + min(31, floor(32 · ehs))`, the same for every spot, so a trained model sees a stable layout.
- **Adapter:** `PT.cfvnLeaf(pre, model)` maps solver buckets onto the fixed buckets by weight, and the outputs back. It multiplies by the opponent mass each entry faces (card removal included) and by the pot, as the default leaf does.
- **Running a model:** ONNX Runtime Web answers asynchronously, while the solver calls the leaf synchronously thousands of times. The documented route is an inference worker: the solver worker writes inputs into a SharedArrayBuffer and waits on `Atomics.wait` until the inference worker writes the outputs. That needs cross-origin isolation, which `server.js` and the deploy headers already provide.
- **Use:** `PT.CFVN.register({ runSync, name })`, then `PT.streetDecision(G, h, asm, sizes, { leaf: pre => PT.cfvnLeaf(pre, model) })`.
- t_street section 2 runs a mock model through the solver and checks the contract, the features, the buckets and that the adapter stays constant-sum.

### Grading and the Settings toggle

- **Settings → Grading engine:** Equilibrium (DCFR), the default, or Fast (1-step) for low-end devices.
- **Equilibrium:** every heads-up flop and turn goes to the street solver first. The 1-step lookahead runs only if the solver declines the spot. The grade badge reads "Street CFR · … ms · …% pot".
- **Fast:** the Phase 1–3 lookahead on flops and turns, as before.
- Rivers (River CFR), push/fold and multi-way spots are unchanged in both modes.
- **Custom sizes:** a custom raise is put on the tree and the street is re-solved. The worker sends back the whole evaluation.

### Solver change: keep the best average (`river_cfr.js`, shared with River CFR)

The browser UI check turned up a flop graded at 3.08% pot, far above the 20 test spots. Tracing exploitability against iteration count showed why:

- **Restart spike:** DCFR's average strategy restarts on powers of 4 (iterations 4, 16, 64, 256, …). Right after the restart at 64 the average holds only a few iterations. On one check-raised flop the exploitability went from 1.1% pot at iteration 50 to 26% at 65, and took until about 150 to recover.
- **Swings:** with γ = 3 the average follows the current strategy closely, so a swing in it shows up. One c-bet flop went from 0.64% at iteration 80 to 5.15% at 95.
- **Why it matters here:** street solves stop at 75–260 iterations, right where these spikes sit. Both spots do converge: 0.005% and 0.023% pot by 1,500 iterations.

`riverSolve` now keeps the best average strategy it has measured. Exploitability is already measured every 25 iterations and at the stop, and the best average is returned when the last one is worse. `spec.keepBest: false` turns this off. `sol.bestAt` names the iteration whose average is returned, and `sol.expl` / `exploitPct` belong to that strategy.

Measured over 76 spots (the 20 below plus 56 scripted c-bet, check-raise, 3-bet-pot and turn spots), iteration-capped:

| Iterations | Median | p90 | Max | Spots > 1% pot |
|---|---|---|---|---|
| 75 | 0.69% → 0.69% | 2.32% → 1.66% | 11.07% → 3.71% | 23 → 22 |
| 100 | 0.37% → 0.37% | 1.13% → 0.94% | 4.36% → 2.38% | 8 → 6 |
| 125 | 0.29% → 0.29% | 0.70% → 0.70% | 2.75% → 1.86% | 5 → 3 |
| 150 | 0.27% → 0.27% | 0.54% → 0.54% | 1.44% → 1.44% | 3 → 2 |
| 260 | 0.25% → 0.25% | 0.29% → 0.29% | 0.67% → 0.54% | 0 → 0 |

**River CFR:** I capped t_cfr's 12 chip-EV rivers at 37, 41, 50, 75 and 100 iterations. Keep-best returned exactly the same exploitability at every cap, because their averages improve steadily, and solve times were the same within noise.

The river budget runs in t_cfr.txt differ from Phase 3's only through the iteration count the 120 ms clock allowed. For example, #31008 got 37 iterations and 6.00% pot this run, against 41 iterations and 4.43% in Phase 3, and the capped runs give exactly those figures either way.

I also tried stopping the restarts after 16. Its results were mixed and sometimes worse (p90 at 125 iterations 0.80%), so the restart schedule is unchanged.

### Worker warm-up

In a fresh worker the precompute needs three to five calls before V8 has fully compiled it: in Chrome the first takes about 60 ms, later ones 25–40 ms. Before the warm-up, the first flop grades took 115–155 ms.

- After `ready`, the worker precomputes four scripted heads-up spots (three flops, one turn), then grades one flop on a 30-iteration budget. Each step is its own task.
- A request that arrives meanwhile goes first. A step that finds one waiting puts itself behind it.
- Each step puts back what it touched: the random generator's state (new `PT.rngState()`) and any precompute it added to the cache. A request's cache entries stay.
- The warm-up feeds the engine structured clones of its hands, the same object shapes a request delivers through `postMessage`. With uncloned hands, the first real request's precompute still took 54–71 ms.
- It costs 200–240 ms of worker time in Chrome, once per page load, usually while the hero is still preflop.

## The 20-spot flop and turn sanity check

Twenty heads-up spots go through `PT.evaluate` at the shipped budget, in Node (t_street section 3). Per street: 3 cash 6-max 100bb, 3 cash heads-up 100bb, 2 MTT 40bb with antes, and 2 against a calling station.

The last column covers the hero's weakest in-range holding (its equity in brackets). It shows how much a zero-equity bluff earns over the best passive option, in % pot, at the opponent's fold rate. The first figure uses the solver's strategy, the second the old one-step lookahead's fold model. Negative means no auto-profit. "bets x%" is how often the solver bets that hand.

| Seed | Street | Spot | Board | Hero | ms | Iterations | Exploitability | Solver mix (hero) | Weakest holding: zero-equity bluff over passive, solver / lookahead |
|---|---|---|---|---|---|---|---|---|---|
| 21000 | flop | cash6 | Jc8dTd | 6c4d | 63 | 125 | 0.27% | 100% Fold | 6s3s (8%): -32.3% / -76.9% |
| 21001 | flop | cash6 | Ad3cTd | Ah4d | 87 | 125 | 0.30% | 100% Call 4bb | 8s5s (10%): -27.8% / -37.0% |
| 21002 | flop | cash6 | 9d7c5h | Td7h | 57 | 125 | 0.23% | 40% Bet 3bb (50%) / 36% Bet 4.5bb (75%) / 12% Bet 2bb (33%) / 11% Bet 6bb (100%) / 1% Check | Js2s (20%): -16.7% / -30.1%, bets 53% |
| 21100 | flop | HU | Jd7d3c | Kh2s | 82 | 150 | 0.21% | 100% Check | 5h2h (14%): -20.7% / -1.0% |
| 21101 | flop | HU | 5hKhQs | TcTs | 88 | 175 | 0.25% | 43% Check / 31% Bet 2.5bb (50%) / 26% Bet 1.7bb (34%) | 7d2d (14%): -10.1% / 2.3% |
| 21102 | flop | HU | 9sTdTc | AhKc | 101 | 161 | 0.26% | 44% Bet 1.7bb (34%) / 22% Bet 2.5bb (50%) / 20% Bet 3.8bb (76%) / 8% Check / 6% Bet 5bb (100%) | 3h2h (16%): -23.8% / 1.2% |
| 21200 | flop | mtt40 | 5c9s5h | As6c | 55 | 75 | 0.27% | 100% Call 2.3bb | 3d2d (14%): -23.9% / 59.0% |
| 21201 | flop | mtt40 | Ts2h2s | Tc9d | 63 | 75 | 0.22% | 100% All-in 31.6bb | 7c3c (16%): -19.6% / 54.1% |
| 21300 | flop | station | 4s7c2h | 8c3d | 89 | 150 | 0.28% | 100% Check | 9d6d (20%): -33.8% / -34.3%, bets 4% |
| 21301 | flop | station | 5dTs9s | Jh5s | 92 | 125 | 0.22% | 65% Check / 35% Bet 1.8bb (33%) | Qc2c (15%): -35.2% / -29.4% |
| 22000 | turn | cash6 | 7dAh2cTh | 7s5d | 39 | 100 | 0.21% | 100% Check | Qc8c (6%): -2.7% / -3.0%, bets 8% |
| 22001 | turn | cash6 | 2d9dTh8h | AsJc | 108 | 202 | 0.36% | 99% Check | Kc3d (18%): -21.2% / -6.2% |
| 22002 | turn | cash6 | 2hKdQh4h | Tc3d | 116 | 221 | 0.66% | 100% Check | 7d3d (13%): -13.3% / -12.1%, bets 3% |
| 22100 | turn | HU | 6d6h9c2c | Jh3c | 78 | 125 | 0.20% | 100% Check | 8d4d (10%): -9.9% / -4.3% |
| 22101 | turn | HU | TsKs8hAc | 8c2h | 107 | 199 | 0.37% | 74% Bet 1.7bb (34%) / 24% Bet 2.5bb (50%) / 1% Check | 5c4h (11%): -10.1% / -10.6%, bets 2% |
| 22102 | turn | HU | 9h4dAhTd | Kc3s | 67 | 100 | 0.18% | 100% Check | Js6h (17%): -9.4% / -9.0% |
| 22200 | turn | mtt40 | 2hAc6c5h | 8h4s | 34 | 50 | 0.22% | 50% Check / 49% Bet 4.5bb (33%) / 1% Bet 6.9bb (50%) | KcJh (19%): -12.1% / -11.7% |
| 22201 | turn | mtt40 | 8cKc9s6c | Qh2h | 40 | 100 | 0.20% | 100% Check | QhJd (15%): -14.0% / -11.8% |
| 22300 | turn | station | Jc5s6s3c | 5h2c | 94 | 150 | 0.24% | 40% Bet 6bb (100%) / 31% Bet 4.5bb (75%) / 24% Bet 9bb (150%) / 5% Bet 3bb (50%) | Td8s (12%): -6.8% / -26.8%, bets 59% |
| 22301 | turn | station | 9cAsJc3h | Kd4d | 79 | 125 | 0.27% | 100% Check | 7h6s (11%): -6.7% / -13.2%, bets 51% |

| Check | Result |
|---|---|
| Graded by Street CFR, with finite EVs, fold = 0.00 and frequencies summing to 1 | 20/20 |
| Deterministic: re-solving to the same iteration count gives the same exploitability | 20/20 |
| Exploitability of the bucket game | median 0.24%, max 0.66% pot (target 0.30%) |
| Latency in Node, whole `PT.evaluate` | median 80 ms, p95 108 ms, max 116 ms |
| **Pure-air auto-profit:** a zero-equity bluff beats passivity by > 1.5% pot with the weakest holding | **0/20 under the solver.** The one-step lookahead showed it in 3/20: 21101 (+2.3%), 21200 (+59%) and 21201 (+54%) |
| Air's one-node deviation gain stays inside the exploitability bound (opening decisions and the hero's node) | 20/20 (all hands 20/20) |
| Air hands that check are never out-earned by a zero-equity bluff (allowed +1% pot) | 20/20, worst −2.41% pot |
| **Value to bluff:** value outnumbers air in every betting range that ≥ 3% of the range takes | 99/99 ranges |
| Air in a betting range ≤ the river break-even share s/(1+2s) + 10 points | 99/99 ranges |
| Against a calling station, the vs. Table rows come from the style-locked solve | 4/4 |
| **Capped defenders** (the 22 turn-barrel textures of t_sanity section 4) | Betting air profits in 22/22, and every case is an equilibrium one: deviation bound, air buckets, and the solver bets the weakest hand wherever that profits, 22/22 each |

Betting ranges by size (medians over the 99 ranges), with the river's polar bluff share for reference:

| Bet size | Ranges | Value | Bluff-catchers | Air | River bluff share at that size |
|---|---|---|---|---|---|
| ≤ 50% pot | 39 | 25.5% | 60.6% | 1.1% | 21.3% |
| 50–100% | 36 | 47.3% | 26.6% | 14.8% | 30.3% |
| 100–200% | 17 | 57.2% | 1.1% | 17.1% | 37.5% |
| over 200% | 7 | 53.8% | 0.0% | 0.0% | 43.3% |

Small bets are merged (value plus bluff-catchers, almost no air). Larger bets polarize, with air staying under the river's break-even share. That is the expected shape one street before the river, where air keeps some equity.

## Worker latency (Chrome, real `worker.js`, page at 127.0.0.1:8080)

Measured in the desktop app's browser pane (Chromium). The page was served by `node server.js`, cross-origin isolated, and requests went through `new Worker('js/worker.js')`. `ms` is the worker's own `PT.evaluate` time; the round trip adds `postMessage` both ways. Percentiles are nearest-rank.

| Case | n | Median | p95 | Max |
|---|---|---|---|---|
| **Warm worker: the 20 spots × 3 passes × 2 workers** | 120 | **84.6 ms** | **105.5 ms** | 110.1 ms |
| Flops only | 60 | 89.3 ms | 102.4 ms | 105.5 ms |
| Turns only | 60 | 77.6 ms | 107.6 ms | 110.1 ms |
| Round trip from the page | 120 | 85.4 ms | 106.1 ms | 110.7 ms |
| First flop request after the warm-up (fresh workers) | 10 | 102.5 ms | 109.5 ms | 109.5 ms |
| 56 scripted spots (c-bet, check-raise, 3-bet pot, turn barrel, facing a turn bet) | 56 | 70.7 ms | 100.2 ms | 103.0 ms |
| Fast (1-step) mode, the 20 spots | 20 | 38.5 ms | 62.7 ms | 62.7 ms |

- **Over 120 ms:** none of the 120 warm evaluations, none of the 56 scripted ones.
- **Exploitability** (warm runs): median 0.27%, p95 0.76%, max 1.21% pot; median 125 iterations. Keep-best returned an earlier average in 4 of 120.
- **Scripted spots:** median 0.27%, p95 0.90%, max 1.11% pot. Only one spot was over 1%, the check-raise example above.
- **A request sent the moment the worker says ready:** the evaluation itself took 84–109 ms, but the round trip was 141–166 ms because it waits for the warm-up step under way. That happens when a reload restores a hand at a flop or turn decision.
- **Warm-up cost:** 198–241 ms of worker time (3 fresh workers).
- **Before this phase's fixes** (no warm-up, no keep-best, same 20 spots × 3): median 88.4 ms, p95 109.5 ms, max 136.8 ms (1 of 60 over 120). The first solve in a fresh worker took 154.5 ms.

In Node, t_street section 5 runs worker.js in a `vm` context. There every global lookup goes through the context object, so the same work takes 1.8–2.2× as long (median 107 ms, max 128 ms in the saved run). Section 5 reports that latency but doesn't assert on it.

## Changes to existing suites (all disclosed)

- **t_sanity section 4, the turn overbet check:** now tests the lookahead rows (`PT.evaluate(G, h, { look: true })`), as section 4's river checks already did in Phase 3.
  - On these turns the defender's check-call-check range is capped. The exact equilibrium bets the whole range, air included, and profits, which breaks the lookahead's MDF assumption that the check expected.
  - The solver's own no-auto-profit properties are tested in t_street (deviation bound, air buckets, weakest holding).
- **t_phase2:** the script order includes `street_cfr.js` and `cfvn_leaf.js`. The worker's DOM check includes `session.js`, which the worker now loads for the warm-up.
- **All loaders** (t_runs, t_post, t_stress, t_cfr, t_phase2, calib, diag, assert_*) load `street_cfr` and `cfvn_leaf`.
- **t_cfr:** the grade-mix function it extracts from app.js now lists 'Street CFR' among the solved methods, inline (t_cfr evaluates that function alone).
- **t_street (new)** section 1 also checks keep-best on the check-raised flop above: capped at 75 iterations it returns the iteration-50 average, identical to a 50-iteration solve.

Criteria I changed in my own first draft of t_street, with the reasons:

- **Polarity:** I first required betting ranges to be polar (value and air, few bluff-catchers). Small OOP leads are legitimately merged, and the catcher class includes top pairs that bet for protection, so 56/57 ranges failed. The check now uses the theory bound: air in a betting range is at most the river break-even share s/(1+2s) plus 10 points. Air on the flop and turn keeps some equity, so it may bluff a little more than on the river.
- **Air probe:** the "weakest holding" first picked the lowest-strength combo, which was sometimes a combo draw (7c4c). It now takes the combo with the lowest exact equity against the opponent's range, among the 25 weakest in-range combos.
- **Section 4 (22 turn-barrel textures):** I first required at least 90% of air to bet. That is the capped-defender case above, not a law. The check now uses the deviation bound, the air-bucket check, and requires the weakest hand to bet at least half the time wherever a zero-equity bluff is profitable.
- **Worker latency in Node:** worker.js runs there in a `vm` context, where every global lookup goes through the context object. The same work takes 1.8–2.2× as long as on the page, so section 5 reports that latency without asserting on it. The browser numbers above are the real ones.

## Engine changes outside the new modules

- **evaluate.js:**
  - Heads-up flops and turns in Equilibrium mode run the solver first and skip the lookahead (`E.lazy`). The lookahead runs only when the solver declines, in Fast mode, or with `o.look` (tests).
  - `o.mode` ('dcfr' | 'fast') and `o.look`.
  - Shared `rowsFromDecision`, `streetRows` and `riskOf`; solver rows now carry the option risk fields (`A`, `excess`).
  - `PT.SOLVED_METHODS` lists 'River CFR' and 'Street CFR'. The setup time is recorded as `cfr.setup.ms`, which the parity tests ignore with the other timings.
- **river_cfr.js:** keep-best (above), on by default for River CFR and Street CFR; `sol.bestAt`. Evaluations record it as `cfr.bestAt`.
- **core.js:** `PT.rngState()`, so the worker's warm-up can put the random generator back.
- **street_cfr.js:** `PT.streetCache` has `keys()` and `delete(k)` for the warm-up.
- **worker.js:** loads `street_cfr.js`, `cfvn_leaf.js` and `session.js`; passes `mode`; a custom size on a solved street sends back the whole evaluation; the warm-up.
- **solver.js:** passes `mode` through on both the worker and the main-thread fallback.
- **app.js / index.html:**
  - Settings gains the Grading engine select (saved as `engine`).
  - The grade shows "Solved for this heads-up flop/turn one street deep" and the solver mix line for Street CFR.
  - The coach prompt labels the solver rows.

## Limits

- **Exploitability is measured in the bucket game.** It says how close the solve is to the equilibrium of the abstraction (28 buckets a side, the leaf's values), not of the full game.
- **Few iterations, higher exploitability:** a spot that gets few iterations in 100 ms (a big tree, a slow device) can still end above 1% pot. Capped at 75 iterations, 22 of the 76 spots did. In the browser runs above the worst was 1.21%. The badge shows the figure reached. Phase 5's WASM solver is meant to raise the iteration count.
- **The leaf is a model.** Its realization factors are reasoned, not trained. The CFVN contract is there to replace them with a trained network.
- **First request during the warm-up:** a flop or turn request in the first quarter second after the page loads waits for the warm-up step under way. It measured 55–70 ms of waiting. This happens when a reload restores a hand at a flop or turn decision.
- **Node latency margin:** t_street asserts < 120 ms for the 20 spots in Node. The saved run's max was 116 ms, so a busy machine could tip it over.
