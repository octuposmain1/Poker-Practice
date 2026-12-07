# Phase 3: CFR solvers and the preflop table

Commands:

```
node tests/t_cfr.js               # 62 checks: the Phase 3 verification list
node tests/t_sanity.js            # the Phase 1 sweep (also runs t_runs, t_post, t_stress, assert_p3/p4/p6)
node tests/t_phase2.js            # hosting, storage, worker, coach, page
node tools/build_preflop_table.js --check   # validate the shipped preflop table
```

**Results:**
- **t_cfr:** 61 passed, 1 failed. The one failure is the river speed target, covered in the next section.
- **t_sanity:** 109 passed, 0 failed.
- **t_phase2:** 80 passed, 0 failed.

The full outputs are in [t_cfr.txt](t_cfr.txt) (and [t_cfr.json](t_cfr.json)), [t_sanity.txt](t_sanity.txt) and [t_phase2.txt](t_phase2.txt).

## The open item: river solver speed

The spec asks real NLHE river spots to reach < 0.2% of the pot in < 60 ms. These are the measured results:

| Spots | Within 60 ms | Time to 0.2% pot | At the shipped 120 ms budget | `evaluate()` |
|---|---|---|---|---|
| Chip EV, heads-up rivers (12) | **3 / 12** | median 274 ms, p95 854 ms | exploitability median 0.78%, p95 4.4% pot | median 236 ms |
| ICM, 4-handed bubble (8) | 8 / 8 | median 10 ms, p95 33 ms | median 0.08%, p95 0.19% pot | median 40 ms |

Every spot does reach 0.2% pot when given more time (12/12 and 8/8).

**Why it's slow:** a deep-stacked chip-EV river has 600–1,081 live combos and 33–123 tree nodes. One DCFR iteration costs 2–3 ms in JavaScript, and those spots need 50–300 iterations. Bubble spots have short stacks, so their trees are small and they are fast.

The 120 ms shipped budget (from the spec) stops early on the large trees. The app shows the exploitability it reached in the grade badge, for example "River CFR · 138 ms · 4.28% pot".

Ways forward (your call):

1. Let Phase 5's WASM build (SIMD, i16 storage, threads) carry the 60 ms target. The test stays a tracked failure until then.
2. Raise the in-app budget, for example to 300–400 ms. The solve runs in the worker, so the page stays responsive, but the grade appears later.
3. Shrink the tree at the hero's node. Today it holds every size button the UI offers (33/50/75/100/150%/all-in). Keeping only the spec's 33/75/150%/all-in, plus the size actually chosen, would roughly halve that subtree, but some buttons would lose their solved row.

## What shipped

### 3A: `public/js/river_cfr.js`

- **Input:** the river-start snapshot (`G.riverStart`) and both players' active combos (weight > max·1e-4), sorted by showdown score.
- **Tree:** a flat tree with bets of 33/75/150% and all-in, raises of 2.5x and all-in, and at most 3 raises. The river actions already played sit on it exactly.
  - At the hero's decision the tree holds exactly the hero's option sizes, plus any custom size.
  - Bets are capped at the effective stack. In the ICM stacks the excess goes back to its owner.
- **Terminals:** inclusion–exclusion over cards, O(N) per terminal.
- **Payoffs:**
  - Chip EV.
  - ICM (PT.icm over the full table's stacks, scaled per player around the fold point, which leaves the equilibrium unchanged).
- **DCFR:** α 1.5, β 0, γ 3. The discount and the power-of-4 reset are applied before iteration t is added. Exploitability is checked every 25 iterations as ((brOOP − evOOP) + (brIP − evIP)) / (2 · sumPairs).
- **Stopping:** at < 0.2% pot, 600 iterations or 120 ms (`PT.RIVER_BUDGET`).
- **Output:** values in big blinds with folding = 0.00bb exactly, plus the solver's frequencies.
  - The grade shows the frequencies as "Solver mix with your hand: 67% All-in / 32% Bet 20.3bb (75%)".
  - A custom size is put on the tree and re-solved.
  - ICM solves add "% of the prize pool" to the advanced notes.
- **vs. Table:** a station, nit or maniac is nodelocked to its style-adjusted equilibrium strategy, and the hero best-responds.
- **`evaluate()`:** every heads-up river goes through this solver. Rivers with 3 or more players keep the lookahead.
- **New in this phase:** `sol.nodeValues(id)` gives every combo's action values at a node in one pass. The tests use it.

### 3B: `public/js/pushfold_cfr.js`

- **Game:** heads-up, or SB vs BB with everyone else folded, at ≤ 15bb effective with no raise yet.
  - It uses the 169 hand classes, the PAIR_CNT 169×169 card-disjoint pair counts and the all-in equity table.
  - Payoffs are chip EV, or ICM over the whole table.
- **DCFR:** stops at < 0.005bb. At 10bb chip EV it finishes in 10 iterations: SB pushes 57.4%, BB calls 35.7%, 0.0011bb.
- **Speed:** median solve 1.1–2.2 ms across runs, against a 5 ms target. One run under machine load measured 4.5 ms. The first ICM solve in a session takes 4–7 ms while the ICM path compiles.
- **Where it's used:** bots, range reads (the range viewer) and the grade ("Push/fold CFR").
- **Fade:** from 15bb to 25bb the solved game fades linearly into the regular policy, so play has no cliff at 16bb.
  - The policy carries a shove column (`jam`, `jamTo`) and, for reading a raise that is not a shove, the regular policy's raise column (`reg`).

### 3C: `public/js/preflop_data.js` and `tools/build_preflop_table.js`

- **Storage:** base64, 2 bytes (0–250) per class per node, so 338 bytes per node. The raise share is 250 − fold − call.
  - Rounding is largest-remainder, so no share is off by more than 2/3 of a step (1/375).
- **Lookup:** by format (`cash` / `mtt`, plus `+ante`), table size, position, situation (`rfi`, `vsOpen@POS`, `vsJam@POS`) and effective stack.
  - Depths in between are interpolated linearly. Outside the stored depths the lookup returns null.
- **Order in `policyFor`:** exact push/fold first, then a live table entry (source `solver` or `import`), then `prePolicy`. Styled players keep their own read under vs. Table.
- **Shipped baseline:** 80 nodes. They are heads-up SB push and BB call charts from the push/fold solver, at 2–15bb, for all four formats.
  - The build checks each node against a fresh solve (within 1/500) and checks that ranges narrow as stacks deepen.
  - This is the only chart family we can generate and verify ourselves. Multi-way charts come from imports.
- **Imports:** `--import FILE` reads CSV (`format,n,pos,sit,depth,hand,fold,call,raise[,jam]`) or JSON.
  - The importer requires all 169 classes and refuses bad positions or situations and shares that don't sum to 1.
  - A refused import leaves the table untouched. `--drop-imports` removes imported charts.
- **Size:** `preflop_data.js` is 48 KB.

## Verification (t_cfr.js)

| # | Check | Result |
|---|---|---|
| 1 | Clairvoyance toy game: value bets 100%, bluffs B/(P+B) per value bet, calls P/(P+B), < 0.05% pot (pot, 2x, ½ and ⅓ pot bets) | Exact to 4 decimals, 0.0018–0.0019% pot; indifference gaps ≤ 0.016% pot |
| 2 | Real rivers: no NaN, frequencies sum to 1, fold = 0.00bb | 20/20 spots |
| 2 | < 0.2% pot in < 60 ms | Chip EV 3/12 (**FAIL**); ICM 8/8 |
| 2 | Best-response consistency at the hero's node | Gain ≤ 65% of what the exploitability allows (bound 100%) |
| 3 | Stops at 1/4/16/64/256 iterations and on a 0 or 5 ms clock: normalized strategies | Worst error 4e-16 |
| 4 | Grade mix line, custom size re-solve, 3/4/6-way rivers on the lookahead, push/fold through `evaluate()` | All pass |
| 5 | Nodelocked station: fewer pure bluffs, thinner value | Air bets 38.3% → 4.9%; 50–75% equity hands bet 35.7% → 45.1% |
| 6 | 10bb HU bounds, < 5 ms, ICM tightening, bots / range reads / grade, the 15–25bb fade | All pass |
| 7 | Encoding, lookup and interpolation, baseline vs fresh solves, fallback, CSV/JSON import, hostile input | All pass |

Corrections made to my own first draft of t_cfr.js, with the reasons:

- **ICM pushing:** I had expected the small blind to push *tighter* under ICM. On a 4-handed bubble with 10bb each, the big blind calls 18.8% (55.2% in chip EV), and against that the small blind pushes any two cards (72.8% in chip EV). The fixed check tests what ICM actually guarantees: the caller tightens.
- **Per-hand indifference:** I had required the hero's own hand to be indifferent within 1% pot. The hero calls down with anything, while the range tracker gives the hero's actual combo little weight, and rare combos converge slowest (one was 3.9% pot off in a spot solved to 0.11%). The check now uses the correct property: at the node, the whole range's gain from switching actions is at most the best-response gain, which the exploitability bounds.

## Changes to existing suites (all disclosed)

- **t_sanity section 4** (no pure-air river/turn auto-profit) now tests the lookahead rows (`E.look`) for river bets and raises.
  - The exact equilibrium can legitimately bet a whole range profitably when that range dominates, which breaks the lookahead's MDF assumption.
  - The solver's own properties are tested in t_cfr.
- **t_sanity section 6** at ≤ 15bb is stricter. It now also requires `method === 'Push/fold CFR'`.
- **assert_p6:** the heads-up 60bb vs 20bb read margin went from 0.2 to 0.1.
  - At 20bb the shove reads as the faded push/fold range, which is wider. The file has a comment explaining this.
- **t_phase2:**
  - River parity between the worker and the page uses an iteration-capped budget (`{ maxMs: 1e9, lockMs: 1e9, maxIter: 50 }`), because time-based stops differ between threads.
  - Added a check for parity of the river custom-size re-solve.
  - The script-order and DOM checks include the new modules.
- **All loaders** (t_runs, t_post, t_stress, calib, diag, assert_*) load `river_cfr`, `pushfold_cfr` and `preflop_data`.

## Engine changes outside the new modules

- **game.js:**
  - `policyFor` checks push/fold, then the table, then `prePolicy`.
  - `botDecide` shoves to `jamTo` with the same random draw.
  - `trackOne` reads shoves from `jam` and other raises from `reg`.
  - `nextStreet` takes the river-start snapshot.
- **evaluate.js:** `RIVER_BUDGET`, `riverRows`, `useRiver`, the river re-solve in `evalCustom`, and push/fold rows on preflop decisions.
- **worker.js / solver.js:**
  - The budget is passed through.
  - A river custom size sends back the whole re-solved evaluation.
- **app.js / views.js:**
  - The grade shows the solver mix line.
  - Muted text and badges vary by method, and ICM solves add a prize-pool note.
  - The coach prompt gets the solver mix.
  - The slim validator keeps `freq` and `m`.
- **index.html:** loads `river_cfr.js`, `pushfold_cfr.js` and `preflop_data.js` (in that order, after `game.js`) and adds the `.mix` style.

## Browser check (local server, Chrome-based pane)

- The page loads all 15 scripts in order. The table has 80 nodes, there are no console errors, and the page is cross-origin isolated.
- **In the worker:**
  - Heads-up river: River CFR, 217 ms, 0.86% pot.
  - Custom size: re-solved, 8 rows summing to 1.
  - 10bb heads-up preflop: Push/fold CFR, push 57.4%.
- **A hand played in the UI:** the river grade showed "Solver mix with your hand: 100% Check" and "River CFR · 138 ms · 4.28% pot, computed in a background worker".
