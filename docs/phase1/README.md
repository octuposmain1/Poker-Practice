# Phase 1: engine fixes, UI fixes and the sanity sweep

Command: `node tests/t_sanity.js <app dir> all`. The same test file was run against the untouched copy
(before) and against `public/` (after). The full outputs are in [sanity_before.txt](sanity_before.txt) and
[sanity_after.txt](sanity_after.txt).

**Before: 58 passed, 49 failed. After: 108 passed, 0 failed.**

## Before and after, by check

| Check | Before | After |
|---|---|---|
| 1 trash, chip EV (strict, +0.05bb) | 3-bets 1562/4638 over (max +1.98), 4-bets 463/1104 (max +4.73) | 0 over in every category |
| 1 trash, blind vs blind with BB ante (+0.35bb) | 3-bets 149/321 over (max +2.67), 4-bets 75/156 (max +4.73) | 0 over (max +0.31) |
| 1 repro: 9-max 24.5bb, CO 2bb, SB 8c3s | Raise best: +0.28 cash, +0.96 MTT | Fold best |
| 2 AA/KK never prefer a jam at 50bb+ | jam best in 38/372 spots | 0/372 (closest: KK 55bb MTT, raise +9.99 vs jam +9.65) |
| 3 depth cliffs (max 8 points per 1bb) | 24 points at 40→41bb (nR2), 16–17 points at 60→61bb (nR3) | max 6.6 points |
| 4 river bluff bet (1% of pot) | 17/22 textures over (max 4.9%) | 0/22 |
| 4 turn overbet, zero-equity bluff | 10/22 over | 0/22 |
| 4 bluffShare never falls with size | falls past 2x pot | monotone |
| 4 defend floor turn / river | 0.97 / 0.97 | 1 / 1 |
| 5 per-caller bubble-factor risk | BTN 30 / SB 30 / BB 30bb | 12 / 20 / 30bb (exact) |
| 6 bubble BF / need ([20,20,20,20]) | 1.317 / 30.5% | 2.036 / 40.4% |
| 6 bots tighten on the bubble | open ratio 1.00, river defence ratio 1.00 | 0.71 and 0.68 |
| 6 heads-up BF | 1.0000000000000016 | exactly 1 |
| 7 squeeze cold-caller continues | 2.6% / 1.8% of its range | 40–47% |
| 7 cold 4-bet defence (unacted) | 5.5% / 3.8% of hands | 2.2% / 1.8% |
| 7 16bb limper vs iso | 15% continue; 72o iso +2.02bb | 38–88% continue; 72o iso −0.22bb |
| 7 4-bet bluff share | 0–13% | 25.6–30.0% |
| 8 prizes cap / "Street: " prefix / note debounce | 10 / doubled / 1200ms | 9 / stripped / 500ms |
| 9 calibration, t_runs, t_post, t_stress, assert_p3/p4/p6 | green | green |

## Speed

Evaluate time on a fixed set of spots (`bench.js`, warm cache):

| Street | Before | After |
|---|---|---|
| Preflop | 0.45 ms | 0.93 ms |
| Turn | 22.8 ms | 4.9 ms |
| River | 18.1 ms | 2.3 ms |

A first, cold call on the turn is 27 ms before and 30 ms after.

Existing suites:

| Suite | Before | After |
|---|---|---|
| t_stress 300 | 13.8 s | 9.2 s |
| t_runs eval | 7.0 s | 4.4 s |
| t_post | 0.4 s | 0.4 s |

## How check 1 is scoped (and why)

Each scope is reported on its own lines.

- **Strict, +0.05bb.** Cash and MTT spots that are not blind vs blind.
- **Blind vs blind with the 1bb big-blind ante, +0.35bb, own line.** This covers heads-up and the SB first in.
  - The ante is dead money. Heads-up and SB-vs-BB ranges open almost every hand against it, so a small trash edge is expected.
  - 71 RFI and 24 3-bet spots sit between +0.05 and +0.31bb.
- **ICM (4-handed bubble, 6-handed final table): information only.**
  - Under ICM, near-any-two steals are correct. Fictitious-play push/fold Nash for this bubble has the SB pushing 99.2–99.6% and the BB calling 9.8–14.2%.
  - Section 6 instead checks the bots' BB call rate against that Nash:
    - 18bb: 0.79 of Nash.
    - 22bb: 0.73 of Nash.
    - 14bb: 0.54 of Nash. This is reported only, because the Phase 3 push/fold solver takes over at 15bb and under.

## Engine changes beyond the item list

- **Committing raises.** A raise that leaves an SPR under 0.75 after the call is answered on equity.
  - The answer blends in smoothly down to an SPR of 0.25, instead of switching at one depth. The hard switch caused the check-3 cliffs.
  - The hero's EV plays the called branch the same way.
- **Jam air.** A hero jam over a raise now carries only as much perceived air as it takes for the callers to stop a pure bluff (`enoughAir` in `game.js`).
  - The old fixed share paid off value jams at depth.
- **Preflop implied odds (hero EV).** A hand ahead of the callers' range also wins part of the stack behind later. This is capped at half the pot.
  - Without it, the one-step lookahead undervalued AA/KK raises against jams.
- **Equity-vs-range cache.** Results of `eqVsRangePost` are kept per board, keyed by a hash of the ranges.
- **Test fix.** The turn air hand could share a card with the preset river card. The hole cards now avoid the whole board.
