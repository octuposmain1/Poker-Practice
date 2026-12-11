//! Heads-up preflop solver: an exact preflop tree over the 169 hand classes, an abstracted postflop (hand-strength and
//! draw buckets on a weighted subset of canonical flops), discounted CFR with public-chance sampling of the board, and
//! a v2 JSON exporter for tools/build_preflop_table.js. Clean-room: it reads only this repository's own data
//! (docs/accuracy/exact_preflop_equity.json) and uses no code or data from tools/flop_ref/.
pub mod cards;
pub mod eval;
pub mod eqtab;
pub mod flops;
pub mod buckets;
pub mod tree;
pub mod solver;
pub mod export;
