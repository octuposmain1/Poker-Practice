//! Per-kernel timings: cargo run --release --example micro
use solver_wasm::kernels;
use std::time::Instant;

fn time(name: &str, reps: usize, elems: usize, mut f: impl FnMut()) {
    for _ in 0..reps / 10 {
        f();
    }
    let t = Instant::now();
    for _ in 0..reps {
        f();
    }
    let ns = t.elapsed().as_nanos() as f64 / reps as f64;
    println!("{:28} {:9.0} ns per call, {:6.3} ns per element", name, ns, ns / elems as f64);
}

fn main() {
    let n = 1081;
    let k = 3;
    let mut r: Vec<f32> = (0..k * n).map(|i| ((i * 7919) % 1000) as f32 - 400.0).collect();
    let mut st = vec![0.0f32; k * n];
    let mut sum = vec![0.0f32; n];
    let a: Vec<f32> = (0..n).map(|i| (i % 13) as f32 * 0.1).collect();
    let mut d = vec![0.0f32; n];
    time("copy k*n", 20000, k * n, || st.copy_from_slice(&r));
    time("regret_match k=3", 20000, k * n, || {
        st.copy_from_slice(&r);
        kernels::regret_match(&mut st, k, n, &mut sum);
    });
    time("mul n", 50000, n, || kernels::mul(&mut d, &a, &st[..n]));
    time("fma n", 50000, n, || kernels::fma(&mut d, &a, &st[..n]));
    time("update_regret n", 50000, n, || kernels::update_regret(&mut r[..n], &a, &d, 0.9, 0.5));
    let mut s = vec![0.0f32; n];
    time("update_sum n", 50000, n, || kernels::update_sum(&mut s, &a, &st[..n], 0.8));
    time("lin3 n", 50000, n, || kernels::lin3(&mut d, &a, 1.0, &st[..n], 2.0, &s, 3.0));
}
