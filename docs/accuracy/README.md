# How accurate is the trainer? Its numbers against exact values

Commands:

```
node tests/t_accuracy.js                 # all nine sections: about 1 hour 50 minutes on this laptop
node tests/t_accuracy.js 1,2,3           # the evaluator, the equity table and push/fold: about a minute
node tests/t_accuracy.js 1,2,3,4,5,6,7,8 --json docs/accuracy/t_accuracy.json        # 67 minutes, mostly the exact turn solves
node tests/t_accuracy.js 9 --json docs/accuracy/t_accuracy_flop.json                  # 42 minutes; needs tools/flop_ref built
node tests/t_accuracy.js 5               # one section; its exact references load from the cache after the first run
node tests/t_accuracy.js 5 --refresh-cache   # solve the references again and replace the cached ones (--no-cache: neither read nor write)
```

**Reference cache.** The exact references are the slow part: the turn solves of sections 5 and 8 and the flop_ref
runs of section 9. Each is filed in `tests/.refcache` (not in git) under a hash of everything that decides it: the
game tree with its payoffs (pot, stacks, sizes, ICM), the board, both ranges, the line, and the solve settings; the
flop_ref runs under their whole input. A rerun loads them and runs only the app's side, so a change to the app is
measured in minutes, not hours, and a change to a reference's game misses the cache and is solved again. Each entry
records the solver build that made it; the report at the end counts entries from another build.

Sections 1–8 are in [t_accuracy.txt](t_accuracy.txt) and [t_accuracy.json](t_accuracy.json) (every compared hand);
section 9, the flop, is in [t_accuracy_flop.txt](t_accuracy_flop.txt) and [t_accuracy_flop.json](t_accuracy_flop.json).
Section 9 needs `tools/flop_ref` built (see [its README](../../tools/flop_ref/README.md)) and is skipped without it.
The runs gave 18 passed and 0 failed (sections 1–8) and 2 passed and 0 failed (section 9). Most checks cover the
measurement itself; the two deep-grade checks (sections 4 and 5) set limits on the final grades. The other accuracy
figures are reported, not graded against a target. Both runs were pinned to this laptop's fast cores (see Notes).

The exact preflop table is [exact_preflop_equity.json](exact_preflop_equity.json). It is made by
`solver-wasm/examples/exact_equity.rs` in 12 seconds:

```
cd solver-wasm && cargo run --release --example exact_equity -- ../docs/accuracy/exact_preflop_equity.json
```

## What "exact" means here

Each part of the trainer is checked against the most exact reference this machine can compute:

| Part | Reference |
|---|---|
| Hand evaluator | The combinatorial count of every seven-card hand by category |
| Preflop all-in equities | Every board enumerated for every pair of hands |
| Push/fold ranges and EVs | The same game solved on exact equities, to 0.000001bb |
| River grades | The same river game solved to 0.01% of the pot |
| Turn grades | The turn and the river solved exactly together: every river card and both streets' betting, to 0.1% of the pot; at a decision a line leads to, that decision solved again on its own, to 0.02% of its pot |
| Flop grades | The flop, the turn and the river solved together over every card by `tools/flop_ref` (built on postflop-solver, test-only), on a small tree, to 0.2% of the pot; re-rooted the same way |
| Multiway equity | The exact equity against two ranges at once: every runout and every pair of opponent hands |
| The preflop lookahead | The solved push/fold game of the same spot |
| The river grade's ranges | The ranges the exact turn solve brings to the river |

These references are the exact values of the games the trainer defines: its bet sizes, its ranges (from the range
tracker) and its payoffs. They are not a commercial solver's output, which uses its own trees and ranges.

## Two grades for every heads-up turn and river

Turn and river decisions against one opponent are graded twice (section 10 has the details):

- **The quick grade** shows at once: River CFR in 120 ms, or Street CFR in 100 ms on the turn.
- **The final grade** replaces it a few seconds later. A second worker solves the river to 0.01% of the pot, or the
  turn exactly with every river card. The grade, the saved hand and the session totals then update.

Multiway turns and rivers, flops and preflop keep the quick grade.

## Summary

| Part | How close to exact | Verdict |
|---|---|---|
| Hand evaluator | All 133,784,560 seven-card hands are counted correctly | Exact |
| Preflop equity table | The exact enumeration, rounded to steps of 1/65,535 (worst error 0.0008 points). The Monte Carlo table it replaced was off by 0.42 points on average | Exact |
| Push/fold | The shipped ranges lose at most 0.0014bb per hand against perfect play. The EVs shown are within 0.2bb | Effectively exact |
| River, final grade | It is the reference solve itself (0.01% of the pot), so it matches it on 108 of 108 hands, including the 12 where the quick grade re-roots differently | Near-exact |
| River, quick grade | The option it calls best costs at most 1% of the pot in 95 of 96 hands (worst 1.2%). At lines the equilibrium almost never takes it can go badly wrong (2 of 18 spots here, up to 52% of the pot); a "provisional" note now flags such lines | Accurate, with one failure mode |
| Turn, final grade | The option it calls best costs at most 1% of the pot in 96 of 96 hands (worst 0.09%, 0.01bb), 0.00% on average, over cash, facing-a-bet and ICM spots; rare lines are re-solved from the decision. EVs of the options a hand plays are off by a median of 0.04bb (0.35% of the pot), at most 0.46bb | Near-exact |
| Turn, quick grade | The option it calls best costs at most 1% of the pot in 74 of 96 hands, and up to 11.8% (135% once, at a line the equilibrium almost never takes, which now shows the "provisional" note). EVs of the options a hand plays are off by a median of 0.70bb (5% of the pot), up to 5.7bb | Rough. The cause is the leaf model, not too few iterations |
| Flop grades (quick only) | The option it calls best costs at most 1% of the pot in 30 of 36 hands (mean 1.7%; worst 49%, at a lead the equilibrium almost never makes). EVs of the options a hand plays are off by a median of 0.58bb (6% of the pot), up to 4.5bb | Rough. The leaf model again; an exact solve needs 1.4–6 GB and minutes per spot, beyond the browser |
| Multiway equity (the lookahead) | Per runout with the pot split among tied players: off by 0.6 points on flops, 0.5 on turns and 0.3 on rivers on average (worst 2.6) | Close |
| The preflop lookahead | Makes the solved push/fold game's shove-or-fold choice for 97% of hands (worst spot 94%), at a cost of 0.001bb per hand; overvalues premium shoves under ICM | Close |
| The river grade's ranges | After an exact turn solve, the river starts from its ranges: the river grade's EVs drift a median 7% of the pot from an equilibrium's, against 21.5% from the range tracker's; the best option is the same in 13 of 14 river starts (9 from the tracker's) and costs 0.28% of the pot on average, up to 3.9%. Otherwise the tracker's ranges stay | Close after an exact turn solve; the largest gap left otherwise |

The rest of this page gives the detail.

## 1. Hand evaluator: exact

`evalCards` was run on every one of the 133,784,560 seven-card hands. Every category count matches the combinatorial
count:

| Category | Count |
|---|---|
| High card | 23,294,460 |
| One pair | 58,627,800 |
| Two pair | 31,433,400 |
| Three of a kind | 6,461,620 |
| Straight | 6,180,020 |
| Flush | 4,047,644 |
| Full house | 3,473,184 |
| Four of a kind | 224,848 |
| Straight flush (4,324 of them royal) | 41,584 |

The run takes about 40 seconds. Every showdown in the trainer is decided correctly.

## 2. Preflop all-in equities: exact

`eqdata.js` holds the 169×169 table of class-vs-class all-in equities. It is the exact enumeration below, rounded to
steps of 1/65,535 and stored as the upper triangle only (equity(B vs A) is 1 − equity(A vs B), and a class against
itself is 1/2): 14,196 entries of 2 bytes, 38,300 bytes as base64, the size of the Monte Carlo table it replaced
(38,305 bytes, 8,000 samples per matchup in steps of 1/250). `tools/build_eqdata.js` writes it from
[exact_preflop_equity.json](exact_preflop_equity.json) and checks its input (shape, diagonal, antisymmetry) and its
rounding.

**The exact table and its checks:**
- Every one of the 2,598,960 five-card boards was enumerated. They fall into 134,459 suit-isomorphism classes, which is
  the known count.
- Every class pair's count of card-disjoint combo pairs equals `PAIR_CNT`.
- Equity(A vs B) + equity(B vs A) = 1 for every pair.
- A separate JavaScript enumeration gives the same four matchups to within 5e-11.

| Matchup | Exact | Shipped table | The Monte Carlo table it replaced |
|---|---|---|---|
| AA vs KK | 81.95% | 81.95% | 81.20% |
| AKs vs QQ | 46.05% | 46.05% | 46.80% |
| 72o vs AA | 11.80% | 11.80% | 11.20% |
| T9s vs 66 | 50.88% | 50.88% | 50.40% |

**The shipped table against the exact one, over 28,392 matchups:** worst error 7.65e-6 (0.502 of a 1/65,535 step:
half a step from the rounding, plus the 32-bit floats the table is held in). The Monte Carlo table was off by 0.42
points on average and up to 2.18 (Q2o vs 95s: 56.80% against an exact 54.62%), with no bias.

An earlier version of this page said a 2-byte table would grow to about 76 KB. That counted every entry; storing the
upper triangle halves it.

## 3. Push/fold: effectively exact

This compares the app's push/fold solve (the shipped table's equities, the app's 25 ms / 0.005bb stop) with the same
game solved on exact equities. Heads-up, chip EV, no antes:

| Stack | SB push %, shipped / exact | BB call %, shipped / exact | Classes that switch action (SB / BB) | Largest EV difference shown | Shipped strategy's exploitability in the exact game |
|---|---|---|---|---|---|
| 2bb | 91.6 / 89.7 | 100 / 100 | 42s, 83o, 82o / – | 0.022bb | 0.28 mbb per hand |
| 5bb | 70.0 / 71.5 | 60.3 / 61.4 | 94s, 84s, 86o, 53s, 43s / T4s, 95s, 97o | 0.056bb | 0.79 |
| 8bb | 62.1 / 61.9 | 42.8 / 44.3 | Q4o / T9o, 98s | 0.069bb (push AA) | 1.07 |
| 10bb | 57.3 / 58.3 | 35.8 / 36.7 | T4s, 84s, 97o, Q6o, 76o, 63s / J8s | 0.125bb | 1.10 |
| 13bb | 49.9 / 51.6 | 29.4 / 30.2 | J4s, 95s, 87o / K5s, Q8s, J9s | 0.201bb (call Q8s) | 1.39 |
| 15bb | 45.1 / 45.7 | 26.7 / 27.7 | T8o / Q9s, QTo | 0.134bb | 1.25 |

All 14 stacks from 2bb to 15bb are in [t_accuracy.txt](t_accuracy.txt).

- **The classes that switch** are hands within a hair of indifference. Getting them "wrong" costs almost nothing.
- **Exploitability:** a perfect opponent could win at most 0.0014bb per hand from the shipped strategy (the table's
  80 baseline charts come from these solves). That is about what the solver's own stopping rule allows (its own
  figures are in the output). The table's noise adds next to nothing.

**Antes and ICM, in dealt hands.** 12 push/fold games from natural deals, where the small blind is first in with
15bb or less: 4 MTT games with antes early on, 4 on the bubble and 4 at a final table (prize equity by
Malmuth–Harville, which matches a separate computation here to 1e-14 of the prize pool). The app's 25 ms solve is
compared with the same game solved to 1e-6bb:

| | Result |
|---|---|
| The app's strategy, exploitable in the converged game | median 1.3 mbb per hand, worst 2.6 (a final table at 14bb, #3668419428) |
| Push and call ranges, app / converged | within 2.7 points of each other (worst: push 72.7% / 75.4% on #3668419428) |
| Worst EV shown | 0.19bb (call 88 on #3668419428) |

ICM and antes are as accurate as the chip-EV games above.

## 4. River grades: the final grade is the reference; the quick grade is accurate except at rare lines

**Setup:**
- 18 river spots: 12 chip-EV heads-up spots (2-handed and 6-max, 40/100/200bb) and 6 four-handed ICM bubble spots.
- 6 hands per spot: the hero's hand and 5 drawn from the hero's range by weight.
- The quick grade at its real budget: 120 ms, WebAssembly single-threaded.
- The reference: the same decision solved by the same code to 0.01% of the pot (25 to 7,125 iterations, at most
  4.5 seconds single-threaded).
- The final grade: `PT.evaluate` with `deep`, the path the background worker takes.

### The final grade

The final grade runs River CFR to 0.01% of the pot, with no clock in the test (the app allows 30 seconds; the slowest
spot here needed 4.5). That is the reference solve, so this check confirms the app's path reaches it rather than
measuring a separate error. On all 108 hands its EVs equal the reference's, and it re-roots exactly as the reference
does. That includes the 2 spots where the quick grade goes wrong below.

What it does not remove: a solve to 0.01% of the pot is an equilibrium of the trainer's river game to within that
margin, and the value of an option no hand ever plays still depends on which equilibrium (see below).

### The quick grade, without the re-root cases (96 hands; see the failure mode below)

| Measure | Result |
|---|---|
| What the app's best option costs in the reference | **at most 1% of the pot in 95/96 hands**, mean 0.03%, worst 1.21% (0.33bb) |
| Same best option as the reference | 79 / 96. The others are hands with two near-equal options |
| EV of the options the reference plays with the hand | median 0.05bb (0.3% of the pot), p90 0.59bb, worst 1.1bb |
| EV of options never played with the hand | median 0.28bb, worst 2.8bb |
| The "EV loss" the grade reports for an option | median error 0.33bb, p90 1.2bb, worst 2.8bb |

**Reading those numbers:**
- **The recommendation is reliable.** The app nearly always names a best option that really is best or tied.
- **The loss figure for a bad option is less precise.** Two things cause it:
  - **Off-path values are not unique.** The value of an option a hand never plays depends on how the opponent would
    answer a line nobody takes, and that differs between equilibria. The reference is one equilibrium, not "the"
    answer.
  - **The biggest trees don't converge in 120 ms.** Two heads-up rivers, at 100bb and 200bb, reached only 2.97% and
    0.74% of the pot in the budget (#3041783678 and #3429060595). They need 2,775–7,125 iterations for 0.01%. The
    one hand over 1% is on #1013975226 (1.21%: 8s5h, call +0.37bb in the quick grade, −0.33bb in the reference).

**The failure mode: re-rooting.**
- **What re-rooting is:** when the opponent's actual line is (almost) never taken in the solve (its reach below 1e-4 of
  the range), the app re-solves from the decision itself, using the opponent's tracked range.
- **Why it can go wrong:** whether a line is "almost never taken" is only clear once the solve has converged. At the
  quick budget it may still look taken, so the app values the decision against a shrinking, unconverged range.
- **How often:** in 2 of 18 spots the quick grade and the converged reference re-rooted differently (12 of 108 hands):
  - **#3668411987, ICM:** the opponent shoves the river, which the equilibrium almost never does. After 50 iterations
    the quick grade still kept the whole street. It valued calling AdJh at +7.5bb, so folding would be graded as a
    7.5bb mistake. Re-solved from the decision, the call loses 32.1bb (52% of the pot). The quick grade says "call"
    and is badly wrong, for AhKc too (41% of the pot).
  - **#3041783678, chip EV:** the quick grade's best costs at most 0.23% of the pot here (184 iterations). With 206
    iterations it cost nothing; with 230, up to 3.6% (Qs4d: it folded where the reference calls for +0.12bb in a 3.3bb pot).
  - Which spots differ, and by how much, depends on how many iterations fit in the budget: in an earlier run
    #1013975226 was a third (9.9% of the pot), and here it re-roots alike.
- **Together:** with these hands included, the quick grade's best option is within 1% of the pot in 105 of 108 hands.
- **The final grade fixes both**, a few seconds later. Until it arrives the quick grade shows, with a note that it
  may still change (and the "provisional" note below).

### The re-root threshold, and the "provisional" note

`tests/t_reroot.js` (4 minutes) measures when the quick and the final river grade disagree about re-rooting, on 180
river spots (120 chip-EV, 60 ICM). For each spot it records the opponent's reach share at the decision (how much of
its range takes the line) in the quick solve and in the final one.

**Raising the threshold does not help.** The share a quick solve measures is noisy, so a higher threshold moves the
disagreements rather than removing them:

| Re-root below this share | Quick and final grade re-root alike |
|---|---|
| 1e-4 (kept) | 174 / 180 |
| 3e-4 | 172 / 180 |
| 1e-3 | 172 / 180 |
| 3e-3 | 170 / 180 |

**What helps is flagging the rare lines.** In all 6 disagreements the quick solve still saw the line taken, but rarely:
by 2.3% to 9.3% of the opponent's range. A quick river grade where that share is below 10% (and that did not
re-root) now says:

> Provisional: only about 8% of your opponent's range plays the hand this way in the quick solve. A quick solve can
> misjudge a line that rare.

- The note marks 18 of the 180 spots (10%), including all 6 disagreements and 4 of the 6 lines whose share was still
  falling between the quick and the final solve. A 15% band would mark 30 spots and catch nothing more.
- It goes away when the final grade lands. With the background solve off it adds "Treat this grade with care" and
  points to the setting.
- Quick turn grades (Street CFR) show the same note below the same share, for the same reason (section 5). Flops,
  which have no final grade, do not.
- **The margin is thin:** the closest disagreement had a share of 9.3%. On a slower device the quick solve runs fewer
  iterations, and shares at a rare line stay higher for longer, so some could sit just above 10%.

## 5. Turn grades: the final grade is near-exact; the quick grade's leaf model costs real accuracy

**Setup:**
- 16 heads-up turn spots, 6 hands each (96 hands), drawn as on the river:
  - 8 chip-EV cash spots of any kind (2-handed and 6-max, 32–194bb behind);
  - 4 where the hero faces a bet or a check-raise (33–195bb behind);
  - 4 four-handed ICM bubble spots with two players left in the hand (23.5–35bb behind).
- Four answers per hand:
  - The quick grade: Street CFR at its real 100 ms budget.
  - The same Street CFR run to convergence (0.03–0.05% of the pot in its own game).
  - The final grade: the app's exact turn solve with section 10's trees in 16-bit storage ("rich" on 11 spots,
    "full" on the 5 too big for rich's 256 MB), stopped at 0.2% of the pot or when it stalls, with no clock here. It
    is read for the same hands, plus `PT.evaluate` with `deep` on the hero's hand, which must give the same values.
  - The reference: the exact turn+river solve on a richer tree. It uses Street CFR's turn tree (33/75/150% bets, 2.5x
    raises, all-in, 3 raises, plus the hero's sizes) and a river tree of 33/75/150% bets, 2.5x raises and all-in
    (2 raises). It covers every river card, solved to 0.1% of the pot in 2–327 seconds, with 48–1,569 MB.
- **The reference is re-rooted at a line's decision.** A whole-street solve converges a decision only as well as the
  line to it is common, since exploitability weighs a decision by how often it is reached. On #3964268037 (a
  check-raise that 2.7% of the opponent's range makes), Ac3d's call EV in the whole-street solve went from −0.32bb to
  +1.28bb to −1.32bb as its target went from 0.1% to 0.02% to 0.005% of the pot. A solve of the decision on its own
  gave +0.07bb and +0.01bb. So when a line leads to the decision (10 of the 16 spots), the reference solves it again from
  the decision, with both ranges set to the whole-street solve's reach there. These solves are small (28–743 nodes) and
  are run to 0.02% of their pot (2–480 seconds; one stopped at 0.03% at the 8-minute cap). At 0.1% a marginal hand
  could still move by 0.2bb: JcTc's call on #3189714203 read −0.43bb, then −0.30bb in a second solve, and −0.22bb
  at 0.02%.

| Measure | Final grade | Quick grade (100 ms) | Street CFR converged |
|---|---|---|---|
| Its best option costs ≤ 1% of the pot | **96 / 96** | 74 / 96 | 78 / 96 |
| Mean / worst cost of its best option | 0.00% / 0.09% of the pot (0.01bb) | 2.47% / 135% (8.8bb) | 1.65% / 57% (17.6bb) |
| Same best option as the reference | 85 / 96 (the others are near-ties) | 57 / 96 | 56 / 96 |
| EV of the options the reference plays with the hand | **median 0.04bb (0.35% of the pot)**, p90 0.19bb, worst 0.46bb | median 0.70bb (5.1%), p90 3.6bb, worst 5.7bb | median 0.90bb (5.9%), worst 5.8bb |
| EV of the options it never plays with the hand | median 0.49bb, worst 3.5bb | median 2.7bb, worst 20.5bb | median 2.6bb, worst 20.3bb |
| The "EV loss" the grade reports | median error 0.45bb, p90 2.7bb, worst 3.5bb | median 2.3bb, p90 9.6bb, worst 20.5bb | median 2.3bb, worst 20.3bb |
| The hand's solver mix against the reference (total variation) | median 0.02 | median 0.16 | median 0.16 |

By kind of spot:

| Kind (hands) | Final grade: best costs ≤ 1% / worst | Final grade: EV of options played, median / worst | Quick grade: best costs ≤ 1% / worst | Quick grade: EV of options played, median / worst |
|---|---|---|---|---|
| Cash (48) | 48 / 48, worst 0.07% | 0.05bb / 0.46bb | 39 / 48, worst 11.8% (5.6bb) | 0.80bb / 5.7bb |
| Facing a bet (24) | 24 / 24, worst 0.09% | 0.01bb / 0.24bb | 17 / 24, worst 11.6% (1.9bb) | 0.07bb / 3.6bb |
| ICM (24) | 24 / 24, worst 0.02% | 0.03bb / 0.08bb | 18 / 24, worst 135% (8.8bb) | 1.02bb / 1.9bb |

**The final grade:**
- **The recommendation is right:** its best option costs at most 1% of the pot in every hand; the test's limit is 1%.
  The worst, 0.09% (0.01bb), is KcJs on #1161905751, facing a check-raise to 5bb: it raises to 17.5bb (0.08bb against
  0.04bb for calling), where the reference calls (0.03bb against 0.01bb). A near-tie both ways.
- **Rare lines are re-solved from the decision.** The final grade's own solve is whole-street, so at a decision few
  of the opponent's hands reach, its values are less converged. When under 5% of the opponent's range reaches the
  decision (and more than the 1e-4 where it re-roots on the tracked ranges), the app solves that decision again from
  its own solve's reach there, for at most 8 seconds, and uses the result if it reaches 0.5% of its pot (section 10).
  That happened on 4 of the 16 spots here (lines that 0.6–4.3% of the opponent's range takes in the app's solve;
  28–126 nodes, 0.7–13 seconds single-threaded with no clock, 0.14–0.17% of their pot). An earlier run's worst case,
  JcTc on #3189714203 (facing a 12.3bb bet that 1.4% of the opponent's range makes), called for +0.09bb from the
  whole-street solve and lost 0.22bb in a 31bb pot (0.72%). The re-solve gives the call −0.12bb and folds, as the
  reference does (−0.22bb). t_deep.js checks this spot both ways.
- **The EVs of the options a hand plays are within a few hundredths of a big blind, at most half a big blind.** The
  worst, 6c6d on #147999525 (pot 47.5bb), is 0.46bb off; its best option costs 0.00% of the pot. That spot's solve stops
  early: 100 iterations, 0.14% of the pot, in 4.8 seconds. On the "full" tree's lighter river (75% and all-in only)
  AsTd there was up to 1.7bb below the reference on every option. On the rich tree it is 0.41bb off.
- **The larger errors are on options nobody plays,** chiefly huge overbet shoves (94.5bb into 11bb on #1401254143:
  −16.0bb against −13.5bb) and raise sizes the final grade's tree has no follow-ups for. Those values are not unique,
  and the trees matter most there. Such an option is a blunder in both solves.
- **ICM:** all four ICM spots fit the rich tree. The EVs of the options a hand plays are off by a median of 0.03bb (0.46%
  of the pot), at most 0.08bb. On the full tree they were off by 0.21bb, at most 0.47bb. These are short stacks
  (24–35bb), where the river tree matters most.
- **Its solves here:** 1.9–116 seconds single-threaded in Node with no clock, 18–220 MB, 0.13–0.21% of the pot. Four
  spots take over a minute, all on the full tree. In the browser the solve runs multithreaded where the page allows
  it (pkg-mt, 2.7–4.3 times faster), with a 60-second cap (section 10).

**The quick grade: more iterations do not help.** The converged Street CFR is no closer to the exact values than the
100 ms grade (played options: median 0.90bb against 0.70bb). The error comes from the model of the game, not from
stopping early.

**The quick grade's badge doesn't show this error:** its "% pot" (0.11–4.99% here) measures distance to the
equilibrium of Street CFR's own simplified game. The converged runs read 0.03–0.05% there, yet their EVs are off by a
median of 6% of the pot.

**The quick grade also fails at rare lines, as on the river.** On #3668416987 (ICM, facing a 3bb bet that 0.47% of
the opponent's range makes), its 100 ms solve rates every option of 6d2s within 0.2bb of zero and picks the 24.2bb
shove, which loses 8.8bb in the reference: 135% of the 6.5bb pot. An earlier run, with a few iterations more or
less, picked a small raise there (0.39%). The final grade folds, as the reference does. As on the river (section 4),
a quick turn grade at a line under 10% of the opponent's range now shows the "provisional" note until the final grade
lands. Here the note shows, since 0.47% of the range takes this line.

**The cause of the general error: the leaf can never pay more than the current pot.**
- Street CFR solves the turn and replaces the river with a leaf. The leaf gives each hand a share of the pot as it
  stands at the end of the turn: "lose + (win − lose) × share", with a share from 0 to 1
  ([street_cfr.js:318](../../public/js/street_cfr.js)).
- Money that goes in on the river is never counted. A strong hand with chips behind wins far more than the current pot.
  A weak hand loses part of its equity to river bets.
- The leaf compresses hands' values toward their equity share. Over the 48 cash hands, the EV for checking compared
  with the reference:

  | Hand strength (exact EV of checking) | Hands | Mean error, quick grade | Mean error, final grade |
  |---|---|---|---|
  | Weak (≤ 25% of the pot) | 22 | +0.89bb (overvalued) | −0.02bb |
  | Middling | 20 | +0.31bb | +0.01bb |
  | Strong (above the pot) | 6 | **−6.6bb** (undervalued) | −0.09bb |

- **The worst case, #387349917** (Jc5h4d2d, pot 16.5bb, 32.5bb behind, hero in position after a check):
  - The wheel (Ad3d) is worth 30.2bb by checking in the exact game; the quick grade gives it 16.2bb. The final grade
    gives 30.3bb.
  - The overpair AcAh is worth 26.9bb by checking; the quick grade gives 15.3bb, the final grade 27.0bb.
  - The quick grade therefore prefers shoving (R32.5) over the exact best, a bet of 8.3bb. For Ad3d that costs 11.3% of
    the pot. The final grade bets 8.3bb with 4 of the 5 hands where the reference does, and checks the fifth (Kd9d)
    at a cost of 0.00%.
- The realization factors (ρ, at most 1.12 for strong value) only move the share within 0 to 1, so they cannot fix
  this. The neural-leaf contract (`cfvn_leaf.js`) has the same pot-share outputs, so a trained model plugged into it
  would hit the same ceiling.

**Possible fix for the quick grade** (not made): give the leaf a value that includes river betting. For example, solve
a small river game per leaf bucket pair, or let a leaf model return values in chips instead of pot shares. The final
grade already removes the error for heads-up turns once it lands.

## 6. Multiway equity: per runout, within about half a point

With two or more opponents, the lookahead (which grades every multiway decision) needs the hero's equity against all
of them at once. Until Phase 3 it took the product of its heads-up equities against each opponent. It now combines
them per runout: on each runout it takes the win and tie chances against each opponent and splits the pot 1/(m+1)
when the hero ties m opponents (`multiEquity` in evaluate.js, a count over m in O(k²) for k opponents), then
averages over runouts. This section measures both against the exact equity against both ranges at once.

**Setup:**
- 16 three-way spots per street, from natural deals (seeds spread as elsewhere), with the ranges the range tracker
  holds at the decision.
- **The exact equity:** every runout, and every pair of opponent hands that shares no card with the other, the hero,
  the board or the runout. Hands that share a card are removed by inclusion–exclusion, and a tie splits the pot among
  the tied players. A brute-force count on AsAh vs KhQh vs JcTc on Kd7c2s gives the same 73.86%.
- **The per-runout rule, from the same counts:** the reference for what the app should compute.
- **The app:** the lookahead's own equity at the decision. On flops it samples runouts (one million hand-runout
  evaluations with two or more opponents; 330 thousand left it 0.33 points from the full count, one million 0.08);
  turns and rivers enumerate every card.

| Street | The app (per runout): mean error | worst | mean signed | The app against the per-runout rule | The old product: mean error | worst |
|---|---|---|---|---|---|---|
| Flop | 0.57 points | 2.58 | +0.22 | 0.08 | 5.50 | 18.42 |
| Turn | 0.48 | 2.12 | +0.45 | 0.00 | 3.76 | 17.31 |
| River | 0.33 | 1.86 | +0.33 | 0.01 | 0.31 | 1.87 |

- **The product underestimated before the river.** Multiplying equities averaged over runouts treats the runouts
  against each opponent as independent. They are not: a card that helps the hero against one opponent usually helps
  it against the other too. On the river there are no runouts left, and the product is nearly exact.
- **Per runout leaves about half a point,** now slightly high: it treats the two opponents' hands as independent of
  each other (a hand one opponent holds cannot be in the other's), which the exact count removes. The test's limit is
  the app against the per-runout rule, 0.5 points.
- **What it means for grades:** multiway flop and turn grades no longer see the hero 4 to 6 points weaker than it is.
  On the river nothing changes.

### Preflop

Preflop the lookahead also took the product of heads-up equities until December 2026, and there it was far off: T5s
in the CO against three limpers and three players still to act read about 1% (it has about 13%). It now uses
`preMultiEquity` (evaluate.js): nobody calling and exactly one caller are exact (the preflop equity table), and two or
more callers come from up to 4,000 deals, each drawing the set of callers given that two or more call, a hand for
each from its calling range among the cards not out (redrawn together when two share a card; folders' cards stay in the
deck), and a board. Sampling noise is about half a point of equity at 4,000 deals; against an independent sampler it
agrees within 0.4 points. Each contested
pot is weighted by its size, so a share of a big multiway pot is not averaged as if every pot were the same. The
deals use their own seeded generator, so a grade is reproducible and the game's random stream is untouched.
`tests/t_fixes.js` section 5 checks it against an independent sampler (12.7% against 12.8% on that spot).

The same spot exposed the read of a deep hero jam with no raise before it: a fixed air share that shrinks with the
players left made each of six fold 99.1%, 95% together, so any bluff showed a profit (T5s jamming 107bb into 4.5bb
graded +0.9bb). Deep (over 25bb) cash jams now carry the air it takes for the players left to stop a pure bluff with
`PF.airEq` equity from profiting (`enoughAir`, as over a raise; at most `PF.airOpenMax` of the range), and the hero's
jam over a re-raise is read the same way. On the spot: fold-all 88%, the jam −2.5bb, fold best; AA still jams for
+11bb.

## 7. The preflop lookahead against the solved push/fold game

Most preflop grades come from the one-step lookahead. Its accuracy can be measured where an exact answer exists: in
the push/fold games of section 3, the app replaces the lookahead's fold and all-in values with the solved game's, but
the lookahead computes its own first. This compares the two for all 169 hand classes, in 12 dealt games (MTT with
antes, bubble and final-table ICM).

| | Result |
|---|---|
| Same shove-or-fold choice | **97.4% of hands** on average; worst spot 94.3% (was 92.4%, worst 70.7%) |
| What following the lookahead costs | 0.001bb per hand on average; worst spot 0.002bb (was 0.006bb, worst 0.036bb) |
| Shove EV, lookahead against solved | off by a median 0.08bb (was 0.09bb) |

- **Antes, early stages:** close. It shoves 71–80% of hands where the solved game shoves 67–79%, and agrees on 95–99%.
- **ICM:** close since Phase 4A. On the bubble at 7bb it shoves 53.5% of hands against the solved 53.4% (it was
  35%), and at a final table at 14bb (#3668419428) 79% against 75% (it was 46%), agreeing on 96% of hands (it was
  71%). The old gap came from valuing the pot won when everyone folds as plain chips while the called branches were
  scaled by ICM; a chip won uncontested is worth more prize equity per chip than one won in a big called pot, so fold
  equity was undervalued. The uncontested pot is now scaled by the same gain-per-chip ratio.
- **Where the EVs go wrong:** it overvalues premium hands, most under ICM (AA by 0.2–0.45bb early, 0.45–0.9bb under
  ICM). Its shove EVs rest on a one-step model of how the others answer, not on a solved one. The choice of action,
  which drives the grade, is far closer than the EVs.
- **What it means:** these push/fold spots are graded by the solved game, so this is a measure of the lookahead,
  not of those grades. The lookahead grades every other preflop decision (opens, 3-bets, calls), where no exact
  reference exists yet. Its errors there are likely of a similar size or larger. A preflop chart node that ships
  solved EVs (preflop table v2) replaces the lookahead's rows for that spot; no shipped node carries EVs yet.

## 8. Range drift: the river grade's ranges against the equilibrium's

The river grade, quick or final, solves the river from both players' ranges as the river starts. Those come from the
range tracker, which narrows each range action by action with the trainer's heuristic policy (the way its opponents
play), not with an equilibrium. So a river grade is exact for the river game it is given, but that game's ranges can
differ from the ones an equilibrium of the whole hand would reach.

**The handoff (since Phase 3):** when the hero's turn decision gets the exact turn solve (section 10), the river
starts from that solve's ranges instead, along the line the hand took (game.js `applyHandoff`):

- The solve gives each line from the hero's decision to the end of the turn, with both players' reach per hand. Lines
  that less than 0.01% of either range takes are left out.
- When the river starts and the turn's actions after the decision match a line (bet sizes within 1%), both balanced
  ranges become that line's reach, with the river card's hands removed and 1% of the tracker's range mixed back in, so
  no hand loses all its weight, as in the tracker.
- When the solve comes back after the river has begun, it still replaces the river's start. It replaces the trackers
  only while no one has acted on the river. The deep worker solves a river request from the last exact turn solve of
  the same hand.
- The opponents' real styles (the vs. Table ranges) stay the tracker's.
- Street CFR's lines are not handed on: measured the same way, they drift more than the tracker's (see below).
- Saved hands replayed later and the drills rebuild their ranges with the tracker alone.

**Setup:**
- 8 heads-up turn spots where the hero is out of position.
- The reference: the exact turn solve (the street solver's turn tree with a 75% bet and all-in on the river, 32-bit,
  to 0.2% of the pot), from the same turn-start ranges. Its two most likely lines from the hero's decision to the
  river, replayed in the game.
- 14 river starts (2 lines were left out because the hero does not act first on the river). At each, both ranges and
  the hero's final river grade, from each source against the same grade from the reference's ranges.
- The sources: the tracker; the app's own final turn grade (its default budget and trees, single-threaded, as the
  handoff hands its ranges on); and Street CFR's lines, from the quick turn grade's solve, measured but not used.

| Measure | The tracker | The handoff (the app now) | Street CFR's lines (not used) |
|---|---|---|---|
| Total variation from the reference's range, hero / opponent (median) | 0.37 / 0.35 | 0.06 / 0.11 | 0.38 / 0.60 |
| The hero's river equity against the opponent's range | off by a median 6.5 points, worst 22.8 | off by a median 1.2 points | off by a median 8.4 points |
| The final river grade's option EVs | off by a median **21.5%** of the pot, worst 57% | off by a median **7.0%** of the pot, worst 42% | off by a median 36% of the pot, worst 113% |
| Same best option | 9 / 14 | 13 / 14 | 7 / 14 |
| What its best option costs, in the grade from the reference's ranges | 0.94% of the pot on average, worst 5.97% | 0.28% on average, worst 3.86% | 3.31% on average, worst 28.5% |

- **A total variation of 0.35** means about a third of the range's weight sits on different hands.
- **The handoff's ranges came from the exact turn solve in 12 of the 14 river starts.** On #1401255143 the solve did
  not reach 0.5% of the pot in a minute (it stopped at 1.28%), so the final turn grade stayed the quick one and both of
  its river starts kept the tracker's ranges.
- **Where it helped most:**
  - #2654509761 (Tc4d4h3c2d, the hero 8c3d, checked through): the hero's equity is 82.4% against the tracker's
    range, 60.5% against the handed-on one and 59.5% against the reference's. The grade's EVs drift 1.9% of the pot,
    against 43%.
  - #3668413987 (Ad3d5s5d6h, Ah8c, after a bet and a call): the tracker's ranges make betting best, which costs 6% of
    the pot. The handed-on ranges make checking best, as the reference's do (EVs off by 1.0%).
- **Where drift is left:** #2415159369 (two river starts, 42% and 37%). The app's solve took the "light" tree there
  (turn bets of 33% and 75% only), while the reference has 150% bets and raises; their lines play differently. On
  #4055690904's call of a 3.7bb bet (13%), a line under 1% of both ranges, the reach is poorly pinned down in either
  solve.
- **Street CFR's lines:** the quick turn grade solves the turn with hands grouped into buckets and a model of the
  river (section 5), and its strategies along the way are too rough to hand on. On #74000 its in-position player
  checks back 40% of its range where the exact solve checks back 2%.
- **What it means:** the gap between a final river grade and an equilibrium of the whole hand fell to a third. When the
  exact turn solve is not available (multiway, too big, not converged in time, or skipped because the hero played on
  faster than the worker could keep up), the river starts from the tracker as before. The quick turn grades and the flop
  grades start from the tracker's ranges too.

## 9. Flop grades: rough, and least certain facing a bet; an exact flop solve does not fit in a browser

Flop decisions keep the quick grade: Street CFR in 100 ms, with the leaf of section 5 standing in for both the turn and
the river. This section measures it against an exact solve of the same flop. Its output is in
[t_accuracy_flop.txt](t_accuracy_flop.txt) and [t_accuracy_flop.json](t_accuracy_flop.json); it took 42 minutes.

**The reference: `tools/flop_ref`.** A developer-only tool built on postflop-solver (AGPL-3.0; it is never part of the
app, see [its README](../../tools/flop_ref/README.md)). It solves the flop, the turn and the river together, over every
turn and river card:
- the same spot as the app's grade: the range tracker's ranges at the flop's start, the pot, the effective stack and
  the line, with the hero's own options added to the tree;
- its tree ("small"): flop bets of 33% and 75% of the pot and 2.5x raises; turn and river bets of 75%; an all-in
  whenever the biggest bet is at most 1.5 pots;
- solved to 0.2% of the pot (110–310 iterations, 39–331 seconds and 2.7–12.1 GB on this laptop's 14 fast cores);
- **re-rooted at a line's decision,** as in section 5: when a line leads to the hero's decision, the tool solves the
  spot again with the line forced and both ranges set to the first solve's reach at the decision (12–68 seconds,
  0.6–4.8 GB). Those values are the reference.

**Checking the tool.** On two turn games (check or all-in on both streets), the tool and the app's own exact turn
solver (checked in `t_wasm.js` and section 5) agree:
- the hero's game value: 0.00% of the pot apart, against a bound of 0.04% for two solves at their exploitability;
- the EV of an action both solves play with a hand: at most 0.26% of the pot apart;
- the EV of an action a hand never plays: up to 3.55% apart. Such values are not unique.

**Setup:** 6 heads-up cash spots (2-handed and 6-max, 31–197.5bb behind): 4 of any kind and 2 more where the hero faces
a bet. 6 hands each: the hero's and 5 drawn from the hero's flop-start range. Three answers per hand: the quick grade,
the same Street CFR converged (0.03–0.05% of the pot in its own game), and the reference.

| Spot | Hero's situation | Share of the opponent's range that takes the line, in the reference |
|---|---|---|
| #387355917 Ts5d4s, 6-max, pot 16.5bb, 92.5bb behind | first to act | – |
| #4055695904 7h3sTc, 6-max, pot 18bb, 31bb behind | first to act | – |
| #1401260143 Th2sJs, 2-handed, pot 5bb, 197.5bb behind | checked, faces a 3.3bb bet | 11.9% |
| #1013983226 Td6cTc, 2-handed, pot 2bb, 39bb behind | faces a 1.7bb lead | 0.50% |
| #2415165369 KhKc9h, 6-max, pot 11bb, 95bb behind | faces a 9.4bb lead | 0.0015% |
| #1013984226 3h6cAh, 2-handed, pot 2bb, 39bb behind | faces a 1.7bb lead | 0.0008% |

| Measure | Quick grade (100 ms) | Street CFR converged |
|---|---|---|
| Its best option costs ≤ 1% of the pot | 30 / 36 | 27 / 36 |
| Mean / worst cost of its best option | 1.73% / 49.3% of the pot (1.8bb) | 0.69% / 5.2% (0.6bb) |
| Same best option as the reference | 23 / 36 | 18 / 36 |
| EV of the options the reference plays with the hand | median 0.58bb (6.2% of the pot), p90 3.5bb, worst 4.5bb | median 0.65bb (5.1%), p90 3.2bb, worst 3.9bb |
| EV of the options it never plays with the hand | median 2.5bb, worst 7.3bb | median 1.8bb, worst 6.0bb |
| The hand's solver mix against the reference (total variation) | median 0.39 | median 0.43 |

By the hero's situation (quick grade):

| Measure | First to act (12 hands) | Facing a bet (24 hands) |
|---|---|---|
| Its best option costs ≤ 1% of the pot | 10 / 12 (worst 1.44%) | 20 / 24 (worst 49.3%) |
| Same best option as the reference | 7 / 12 | 16 / 24 |
| EV of the options the reference plays with the hand | median 1.20bb (6.7% of the pot), worst 2.3bb | median 0.51bb (6.2%), worst 4.5bb |
| Total variation of the mix | median 0.06 | median 0.56 |

**What the numbers say:**
- **The recommendation is usually close; the EVs are rough.** The best option costs at most 1% of the pot in 30 of 36
  hands, but the EVs of options a hand actually plays are off by a median of 6% of the pot. That is about the turn's
  quick grade (section 5: 5.1%), with one more street left to the leaf.
- **More iterations don't help.** Converged Street CFR is no closer on the EVs (median 0.65bb against 0.58bb) and
  picks the reference's best option less often (18 against 23). The error is the leaf model of section 5, which here
  stands in for two streets.
- **First to act, the leaf's bias shows plainly.** On #387355917 the reference's check is worth 0.00bb for all six
  hands: after a check the opponent bets its whole range (64% a third of the pot, 36% three quarters), and each of
  these hands folds to it (a separate solve of that line confirms it). The quick grade values the
  check at 0.24–2.27bb, since its leaf pays each hand its equity share of the pot as it stands. It still picks check
  for all six, as the reference does.
- **Facing a bet, the lines are mostly ones the equilibrium avoids.** Three of the four lines are leads that the
  reference's opponent makes with 0.5% of its range or (far) less. There the reference is least certain:
  - the whole-flop solve's own values at those decisions were off from the re-rooted ones by a median of 0.07bb, but
    by up to 3.7bb (18% of the pot), and they picked a different best option in 10 of 24 hands;
  - at such a line both answers depend on whose ranges the line implies: the reference takes them from its own
    solve's reach, the app from the range tracker (section 8), and those can differ a lot.
- **The worst hand, AdJc on #1013984226** (0.0008% line share): the quick grade shoves 39bb (it values that at 3.1bb);
  the reference calls (2.9bb) and gives the shove 1.1bb, so the shove costs 1.8bb, 49% of the 3.7bb pot.
- **At the one common facing-bet line, #1401260143** (11.9%), the quick grade's best option matches the reference
  in 6 of 6 hands at no cost, but the EVs are still off: JdTs's call is 6.7bb in the quick grade and 10.2bb in the
  reference.

**The reference's own tree.** Three spots were solved again on a "medium" tree (turn bets of 50% and 100% instead of
75%). Against it, the small tree's best option costs at most 0.42% of the pot and is the same in 16 of 18 hands; the
EVs of options a hand plays move by at most 0.19bb, except at the rare lead on #1013983226 (0.50% on the small tree,
0.001% on the medium), where QdTs's call moves from 5.6bb to 3.7bb.

**What an exact flop solve costs.** Memory, from the tool's own count before it allocates, with 16-bit storage:

| Tree | Memory over the 6 spots | Spots under 4 GB |
|---|---|---|
| small (above) | 1.4–6.1 GB | 3 / 6 |
| medium | 2.1–9.8 GB | 1 / 6 |
| wide (33%, 75% and 150% bets and 2.5x raises on every street) | 3.5–132.7 GB | 1 / 6 |

It grows with the stack-to-pot ratio: the 197.5bb spot (SPR 39.5) needs 6.1 GB on the small tree and 133 GB on the
wide one; the 31bb spot (SPR 1.7) needs 1.4 and 3.5 GB. The small-tree solves took 39–331 seconds on 14 native
cores, with 32-bit storage.

**What it means for the app:**
- **The quick flop grade is a rough guide.** Its best option is usually close, but its EVs, and the EV loss it
  reports, are off by several tenths of a big blind to a few big blinds, and at lines the equilibrium avoids its
  recommendation can be badly wrong.
- **An exact flop solve in the browser is out of reach.** The WebAssembly solver can address at most 4 GB (and one
  array at most 2 GB). Half the spots need more than that even on the smallest tree and with 16-bit storage, and each
  takes minutes on 14 native threads.
- **So better flop grades need either a better leaf** (a value model that counts the money still to be bet on the
  turn and the river, which would also fix the turn's quick grade) **or a native solver outside the browser.** That
  choice is open.

## 10. How the final grade works

**Two workers.** The engine worker computes the quick grade as before. A second worker (`worker.js?role=deep`) starts
on the first heads-up turn or river and computes the final grade:
- **River:** River CFR to 0.01% of the pot, at most 30 seconds.
- **Turn:** the exact turn and river solve in WebAssembly, with every river card, in 16-bit storage. It takes the first
  of these trees that fits in memory (the hero's own sizes are added to each):
  - **"rich":** turn bets of 33%, 75% and 150% of the pot, 2.5x raises and all-in (3 raises); river bets of 33%, 75% and
    150%, 2.5x raises and all-in (2 raises). This is the reference's tree (section 5).
    - It is used only up to 256 MB. Measured single-threaded with a 60-second clock, every spot up to 224 MB reached 0.5%
      of the pot in 5–53 seconds on it. None of the five spots of 400 MB and more did, and the full tree did on those.
  - **"full":** the same turn; river bets of 75% and all-in (2 raises).
  - **"light":** turn bets of 33% and 75%; the full tree's river.
  - **Stopping:** the solve stops at 0.2% of the pot, after 60 seconds, or when it stalls (at 0.4% of the pot or better,
    with no improvement for 200 iterations). The stall rule exists because 16-bit storage has a floor near 0.2% of the
    pot on big spots: past it, more iterations do not improve the strategy. The best strategy so far is kept.
  - **Giving up on a tree:** a solve stops early when its pace says it cannot reach 0.5% in time. At the first reading,
    that is when 75 iterations at its speed would outlast the clock. Later, it is when its progress (the best so far,
    improving as 1/iterations) projects past twice the clock. The next tree that fits then gets the time left. Its
    result is used if it reaches 0.5% or gets closer.
  - **When it counts:** its result counts if it reached 0.5% of the pot or better; otherwise the quick grade stays.
  - If the opponent reaches the decision with less than 1e-4 of its range, it re-solves from the decision with the
    tracked ranges, as the river does.
  - If it reaches the decision with 1e-4 to 5% of its range, the whole-street solve's values there are its least
    converged (section 5). The decision is then solved again on its own, with both ranges set to the whole-street
    solve's reach there, for at most 8 seconds. Its values replace the whole-street ones if it reaches 0.5% of its pot.
  - The "vs. Table" EVs come from a separate calculation, the best response to the opponent's style (section 12).
  - **The river after it:** the river starts from its ranges along the line the hand took, not the range tracker's
    (section 8).

**Timing.** The background solve starts as soon as the quick grade is in, while you think. Rivers take from
milliseconds to a few seconds. Turns took 1.9–116 seconds single-threaded in Node with no clock here (section 5); in Chrome the
worker uses up to 6 threads, which ran the exact turn solve 2.7–4.3 times faster. Two practice turns played in Chrome on this
laptop refined in 15.5 and 8.5 seconds, and a river in 0.2 seconds (measured before the rich tree and 16-bit storage). If you act faster than it solves, it keeps at most four
decisions (the running one and three waiting); beyond that the oldest waiting one is skipped.

**Memory.** Before building a turn solve, the worker computes its size. In 16-bit storage that is 4 bytes per node and
hand for regrets and strategy sums (with a scale per node), doubled for the best-so-far copy, plus each river card's
output rows and some scratch space. A river card that the board's suit symmetry maps onto another is solved once: a
monotone board has 22 distinct river cards instead of 48. The budget is 768 MB; the multi-threaded WebAssembly module
can hold at most 1 GB. A spot too big for every tree keeps the quick grade. The final grades of section 5 took 18–220
MB.

**What updates.** When the final grade lands, the decision's grade, the saved hand and the session's totals (EV lost,
good decisions, the EV-lost graph) are recomputed. A coach explanation written for the quick grade is dropped if the
grade changed, and the automatic explanation waits for the final grade.

**What you see.** While it runs, the grade says "An exact turn solve is running in the background. This grade may
still change." The badge then reads, for example, "Exact turn · 9.3 s · 0.15% pot · WebAssembly (threads) · refined"
or "River CFR (deep) · …". Without a final grade it says "exact solve unavailable (why)", or "exact solve skipped".

**Settings.** "Refine turn and river grades with an exact solve in the background" is on by default. It is off with the
fast engine and without Web Workers. Turn it off to save battery.

**Tests.** `tests/t_deep.js` checks the turn solve (trees, memory estimate and suit symmetries, the rich tree's cap,
the pace and stall rules, values against a direct solve, re-root, the rare-line re-solve),
`PT.evaluate` with `deep`, the deep worker's messages and cancels, and the client's start, cancel and crash handling.
Sections 4 and 5 above measure the final grades.

## 11. Rake in cash games

Settings has a rake for cash games: a share of the pot, up to a cap in big blinds. It is 0% (off) by default.
Tournaments never pay rake, and every measurement above is without rake.

**At the table:**
- The rake is the share of the pot, up to the cap, rounded down to a chip. One rake is taken over all the pots the
  hand contests, so side pots share the cap, each paying in proportion to its size.
- Only a hand that sees a flop pays (no flop, no drop). A called preflop all-in sees one.
- An uncalled bet goes back before the rake, so it is never raked.

**In the grades:**
- **The heads-up solvers** (River CFR, Street CFR and the exact turn) take their payoffs from one rule. A fold, or a
  showdown at the end of the line, gives the winner the starting pot plus what was called, minus the rake on that pot.
  A tie splits the starting pot less the rake. On the river this is the hand's own rake, except for the rounding to a
  chip. Street CFR's next-street model applies it to the pot as the street ends; bets on later streets would raise the
  pot, and the rake, up to the cap.
- **The lookahead** (multiway spots and preflop) takes the rake from any pot the hero wins after a flop. A contested
  pot always sees one.

**What `tests/t_rake.js` checks** (5% up to 3bb):
- **Settlement:** the amounts, the cap, no flop no drop, the uncalled bet, side pots, and that the chips add up.
- **The payoff rule:** it is checked on 12 river spots. Where the cap applies at every end of the line, the game
  equals the unraked game with the cap taken out of the pot.
- **The solvers:** River CFR gives the same values in JavaScript and in WebAssembly. The exact turn's ends take
  their payoffs from the same rule.
- **The lookahead:** in 116 decisions, every option's EV with rake is between 0 and 3bb below its EV without.
- **The setting:** cash spots, tables and sessions carry the rake; tournaments ignore it; saved hands keep it.

**Rake's effect, in 12 heads-up river spots:**
- The best option is worth 0.23bb less on average.
- It changes in 2 of the 12.
- The effect can go either way: both players' strategies change, so in some hands the hero's best option is worth a
  little more (at most 0.55bb, in a 27bb pot).
- The grade's explanation says when its EVs are after rake.

## Notes

- **Spot seeds:** the game's random generator (xorshift) gives nearly the same first draw for neighbouring seeds.
  `tests/lib/spots.js` steps seeds by one, so the spots of the other suites share whatever that first draw decides
  (for example, heads-up 40bb cash: all 160 seeds from 31000 reach a river decision, none of the 160 from 71000 do).
  This suite spreads its seeds across the 32-bit range instead.
- **Timing:** the quick grades depend on this laptop's speed (Intel Ultra 9 285H, Node, WebAssembly single-threaded,
  plugged in on the Performance power plan). A slower device gets fewer iterations in the same budget. On battery
  saver this suite ran more than twice as slowly, and an earlier run's exact solve of #2654508761 did not reach 0.2%
  of the pot in its 8 minutes.
- **Slow cores:** this processor has 14 fast cores and 2 low-power ones (logical processors 14 and 15) that run the
  solvers about 3 times slower. A run that Windows places there gets about a third of the iterations in the same
  budget, so the runs here were pinned to the fast cores (processor affinity `0x3FFF`):

  ```
  $p = Start-Process node -ArgumentList 'tests/t_accuracy.js' -PassThru -NoNewWindow; $p.ProcessorAffinity = 0x3FFF; $p.WaitForExit()
  ```

  In the browser nothing pins the workers, so on such a processor a quick grade can sometimes get half its usual
  iterations or fewer.

## 12. The vs. Table grade on heads-up turns and rivers

The "vs. Table" EVs answer a different question from the balanced ones: what each option earns against *this* opponent,
as the trainer's bots really play. Until Phase 3 they came from an equilibrium with the opponent's style mixed into its
strategy, which only approximated the bots. Rivers (quick and final) and final turn grades now use the exact best
response (`public/js/table_br.js`):

- The opponent acts by the same policy the game uses for it, from its tracked range, and its range narrows after every
  action as the tracker's does.
- The hero, who knows only its own cards, takes the option worth most at each of its later decisions. Its later sizes are bets of 33%, 75%
  and 150% of the pot, 2.5x raises and all-in.
- Every river card is dealt on a turn. Payoffs are the game's own (side pots, odd chips, rake; prize equity under ICM).
- An opponent action that fewer than 1 in 10,000 of its starting hands take is played as a check or call. On 10 turns
  this moved no option by more than 0.05bb.

It is a calculation in one pass, not an iterative solve. Rivers take tens of milliseconds. Those 10 turns took 2.9 seconds
on average and 9.5 at most, single-threaded in Node, after the exact solve. If it runs out of time (1.5 seconds on a river, 30 on a turn)
the old approximation answers. **The quick turn grade and the flop still use that approximation**, and multiway spots use the
lookahead.

**Checked against the game.** `tests/t_table.js` deals the opponent's hand from its range thousands of times and lets the
game's own bots, board and settlement play each hand out. The average result must match the calculated EV within 4 standard
errors.

**What it exploits.** It is exact against the bots, so it also finds where the bots are unlike people. It found that calling
stations and maniacs stopped folding more once a bet passed about three times the pot: the price they need levels off near
50% equity, and their loose style then lowered it to a fixed threshold. The best play was often a 95bb shove into a 10bb pot.

So their looseness now depends on the bet and the hand (`TYPES.over` and `overKeep` in strategy.js):
- **Bets up to the pot:** exactly as before.
- **Bigger bets:** their extra calls fade with every doubling of the size, faster for the maniac than for the station.
- **Hands that look strong** (about the top 10–20% of all hands) keep paying at any size.

The share of the bot's range that continues on up to 60 rivers per style (100bb, heads-up), before and after:

| Bet, as a share of the pot | 75% | 100% | 150% | 200% | 300% | 600% |
|---|---|---|---|---|---|---|
| Calling station, before | 68% | 65% | 62% | 60% | 57% | 56% |
| Calling station, now | 68% | 65% | 59% | 53% | 45% | 36% |
| – its weakest hands, before / now | 45 / 45% | 41 / 41% | 38 / 34% | 36 / 28% | 35 / 21% | 34 / 12% |
| – its strongest hands, now | 98% | 99% | 97% | 96% | 93% | 96% |
| Maniac, before | 63% | 57% | 50% | 46% | 43% | 41% |
| Maniac, now | 63% | 57% | 49% | 43% | 37% | 30% |
| Nit (unchanged) | 43% | 38% | 31% | 26% | 20% | 12% |
| Minimum defence | 57% | 50% | 40% | 33% | 25% | 14% |

Overbetting a station is still right with good hands, as it is against real ones. When the hero can bet, an overbet's average
gain over the best normal size fell from 7.1bb to 1.3bb against stations, and from 2.8bb to 1.1bb against maniacs.
