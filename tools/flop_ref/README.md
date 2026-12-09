# flop_ref: an exact flop reference for the accuracy run

`flop_ref` solves one heads-up flop spot exactly: the flop's, the turn's and the river's betting, over every turn and
river card. `tests/t_accuracy.js` section 9 uses it to measure the app's flop grade (Street CFR, its 100 ms budget)
against an exact solve of the same spot: the same ranges, pot, effective stack and line, with the hero's own options
added to the tree.

## Licence: test-only, never in the app

It is built on [postflop-solver](https://github.com/b-inary/postflop-solver) by b-inary, which is licensed under the
**AGPL-3.0**. This tool is a developer's measurement aid:

- it is built and run on a developer's machine only;
- nothing from it, and nothing from postflop-solver, is copied into `public/` or served by the app;
- the app's own solvers (`public/js`, `solver-wasm/`) do not depend on it.

Keep it that way. Distributing postflop-solver, or anything built from it, in the app would bring the app under the
AGPL's terms.

**This directory's licence.** Built, `flop_ref` is a work based on postflop-solver, so this directory (its source,
`Cargo.toml` and `Cargo.lock`) is licensed under the **AGPL-3.0-or-later**, the same as postflop-solver: see
[LICENSE](LICENSE). That licence covers `tools/flop_ref/` only. The rest of the repository, the app included, neither
contains nor links any of it: postflop-solver is fetched by Cargo at build time and is not stored in this repository,
and `target/` (the build) is ignored by git.

## Building

Needs the Rust toolchain ([rustup](https://rustup.rs)) and network access the first time, to fetch postflop-solver
(pinned to commit `9d1509fe5077d019825f833eed04b16d342dfda1`) and rayon:

```
cd tools/flop_ref
cargo build --release
```

The binary is `tools/flop_ref/target/release/flop_ref` (`.exe` on Windows). `target/` is ignored by git.

## Running

```
flop_ref SPOT_FILE
```

`tests/t_accuracy.js` writes the spot file and reads the output; running it by hand is only for debugging. The spot
file holds one `key<TAB>value` per line: the board, pot, effective stack, bet and raise sizes per street, the line to
the hero's decision, the hero's options, the stopping target and iteration cap, 16-bit storage on or off, the thread
count, a memory cap, and both ranges as 1326 weights. `src/main.rs` documents every key and the output format.

Memory grows quickly with the tree: a flop with two bet sizes and a raise per street needs gigabytes. `memory` is the
first line printed, and the tool stops before allocating when the game would need more than `max_bytes`.
