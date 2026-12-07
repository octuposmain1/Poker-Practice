//! Exact heads-up turn and river solver for the poker trainer: discounted CFR over a flat betting-tree arena,
//! compiled to WebAssembly (single-threaded `pkg-st`, and `pkg-mt` with the `threads` feature).
//!
//! JavaScript (public/js/wasm_solver.js) builds the tree, the payoffs and the ranges, drives the iterations and the
//! stopping rules exactly as river_cfr.js does, and reads the average strategies back; the solution is then read by
//! the same JavaScript code as a pure-JS solve. See game.rs for the input format.

// Numeric kernels index several arrays by one loop variable; the index form is the clearer one there.
#![allow(clippy::needless_range_loop)]

pub mod eval;
pub mod game;
pub mod iso;
pub mod kernels;
pub mod solver;
pub mod store;
pub mod team;

use wasm_bindgen::prelude::*;

#[cfg(feature = "threads")]
pub use wasm_bindgen_rayon::init_thread_pool;

/// A solver instance for one game.
#[wasm_bindgen]
pub struct Solver {
    s: solver::Solver,
}

#[wasm_bindgen]
impl Solver {
    /// Builds the game (see game.rs for the arrays). `compressed`: 16-bit regrets and strategy sums;
    /// `iso`: merge suit-isomorphic dealt cards; `lock_player` −1, or the player whose strategies `lock` fixes.
    #[wasm_bindgen(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        nodes: &[i32],
        kids: &[i32],
        pay: &[f64],
        cards: &[u8],
        score: &[i32],
        w0: &[f64],
        w1: &[f64],
        board: &[u8],
        compressed: bool,
        iso: bool,
        lock_player: i32,
        lock: &[f64],
    ) -> Result<Solver, JsError> {
        let g = game::build(&game::Input { nodes, kids, pay, cards, score, w0, w1, board, iso, lock_player, lock }).map_err(|e| JsError::new(&e))?;
        Ok(Solver { s: solver::Solver::new(g, compressed) })
    }

    /// Runs `count` DCFR iterations.
    pub fn iterate(&mut self, count: u32) {
        self.s.iterate_n(count);
    }

    /// Exploitability of the average strategies, in chips per compatible pair of hands (river_cfr.js's `expl`).
    pub fn exploitability(&mut self) -> f64 {
        self.s.exploitability()
    }

    /// Keeps a copy of the regrets and strategy sums (the keep-best rule).
    pub fn snapshot(&mut self) {
        self.s.snapshot()
    }

    /// Puts back the last snapshot; false if there is none.
    pub fn restore(&mut self) -> bool {
        self.s.restore()
    }

    /// Average strategies of the root region's decision nodes in input order: k × (input hand count) each.
    pub fn average(&mut self) -> Vec<f32> {
        self.s.average_js()
    }

    /// Values of the actions at decision node `id` (input id, on the root street) for the player to act there, with
    /// both players on their average strategies: k × (input hand count), counterfactual (see Solver::node_values).
    /// Empty if `id` is not such a node.
    pub fn node_values(&mut self, id: u32) -> Vec<f32> {
        self.s.node_values(id as usize).map(|(_, v)| v).unwrap_or_default()
    }

    pub fn iterations(&self) -> u32 {
        self.s.t
    }

    /// Bytes of regrets and strategy sums.
    pub fn storage_bytes(&self) -> f64 {
        self.s.storage() as f64
    }

    /// All bytes held (storage, snapshot, scratch).
    pub fn memory_bytes(&self) -> f64 {
        self.s.memory() as f64
    }

    /// Hands in the solver (the input's plus those added to close them under the suit symmetries).
    pub fn hands(&self) -> u32 {
        self.s.g.n as u32
    }

    /// Dealt cards solved (representatives) and dealt cards in total.
    pub fn solved_cards(&self) -> u32 {
        self.s.g.deals.len() as u32
    }
    pub fn dealt_cards(&self) -> u32 {
        self.s.g.cards_total as u32
    }

    /// Size of the suit symmetry group used (1: none).
    pub fn symmetry(&self) -> u32 {
        self.s.g.group_size as u32
    }

    pub fn sum_pairs(&self) -> f64 {
        self.s.g.sum_pairs
    }
}

/// The build's features: "simd128", "threads", comma separated.
#[wasm_bindgen]
pub fn features() -> String {
    let mut f = Vec::new();
    if kernels::SIMD {
        f.push("simd128");
    }
    if cfg!(feature = "threads") {
        f.push("threads");
    }
    f.join(",")
}

/// Internal benchmark for tests/t_wasm.js: runs one vector kernel `reps` times on rows of `n` floats
/// (0 regret matching k = 3, 1 regret update, 2 strategy-sum update, 3 multiply, 4 multiply-add, 5 terminal
/// combination) and returns a checksum (so the work is not optimised away). Time it from JavaScript.
#[wasm_bindgen]
pub fn bench_kernel(which: u32, n: u32, reps: u32) -> f64 {
    let n = n as usize;
    let k = 3;
    let mut r: Vec<f32> = (0..k * n).map(|i| ((i * 7919) % 1000) as f32 - 400.0).collect();
    let mut st = vec![0.0f32; k * n];
    let mut sum = vec![0.0f32; 2 * n];
    let a: Vec<f32> = (0..n).map(|i| (i % 13) as f32 * 0.1).collect();
    let mut d: Vec<f32> = (0..n).map(|i| (i % 7) as f32).collect();
    let mut s = vec![0.0f32; n];
    for _ in 0..reps {
        match which {
            0 => {
                st.copy_from_slice(&r);
                kernels::regret_match(&mut st, k, n, &mut sum);
            }
            1 => kernels::update_regret(&mut r[..n], &a, &d, 0.9, 0.5),
            2 => kernels::update_sum(&mut s, &a, &d, 0.8),
            3 => kernels::mul(&mut s, &a, &d),
            4 => kernels::fma(&mut s, &a, &d),
            _ => kernels::lin3(&mut d, &a, 1.0, &r[..n], 0.5, &s, 0.25),
        }
    }
    (st.iter().sum::<f32>() + r[..n].iter().sum::<f32>() + s.iter().sum::<f32>() + d.iter().sum::<f32>()) as f64
}

/// Internal (feature "prof"): ms per sweep since the last call.
#[cfg(feature = "prof")]
#[wasm_bindgen]
pub fn profile() -> Vec<f64> {
    solver::prof::take()
}
