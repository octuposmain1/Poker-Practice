//! Times a game dumped from JavaScript (a JSON array of the twelve constructor arguments of `Solver`):
//! cargo run --release --example bench -- game.json [iterations]
use solver_wasm::game::{self, Input};
use solver_wasm::solver::Solver;
use std::time::Instant;

fn parse(s: &str) -> Vec<Vec<f64>> {
    let s = s.trim();
    let inner = &s[1..s.len() - 1];
    let mut out = Vec::new();
    let mut depth = 0;
    let mut cur = String::new();
    for ch in inner.chars() {
        match ch {
            '[' => {
                depth += 1;
                cur.clear();
            }
            ']' => {
                depth -= 1;
                out.push(cur.split(',').filter(|x| !x.trim().is_empty()).map(|x| x.trim().parse::<f64>().unwrap_or(f64::NAN)).collect());
                cur.clear();
            }
            _ if depth > 0 => cur.push(ch),
            _ => {}
        }
    }
    out
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let text = std::fs::read_to_string(&args[1]).expect("read");
    let iters: u32 = args.get(2).map_or(250, |x| x.parse().unwrap());
    let a = parse(&text);
    let i32v = |v: &Vec<f64>| v.iter().map(|&x| x as i32).collect::<Vec<i32>>();
    let u8v = |v: &Vec<f64>| v.iter().map(|&x| x as u8).collect::<Vec<u8>>();
    let (nodes, kids, pay, cards, score, w0, w1, board) = (i32v(&a[0]), i32v(&a[1]), a[2].clone(), u8v(&a[3]), i32v(&a[4]), a[5].clone(), a[6].clone(), u8v(&a[7]));
    for compressed in [false, true] {
        let g = game::build(&Input { nodes: &nodes, kids: &kids, pay: &pay, cards: &cards, score: &score, w0: &w0, w1: &w1, board: &board, iso: true, lock_player: -1, lock: &[] }).unwrap();
        let mut s = Solver::new(g, compressed);
        let t0 = Instant::now();
        // in chunks of 25, as the JavaScript loop between exploitability checks
        let mut left = iters;
        while left > 0 {
            let c = left.min(25);
            s.iterate_n(c);
            left -= c;
        }
        let ti = t0.elapsed().as_secs_f64() * 1e3;
        let t1 = Instant::now();
        let e = s.exploitability();
        let te = t1.elapsed().as_secs_f64() * 1e3;
        println!("compressed {}: {} iterations {:.1} ms ({:.3} ms each), exploitability {:.4} ({:.2} ms), storage {} KB", compressed, iters, ti, ti / iters as f64, e, te, s.storage() / 1024);
        solver_wasm::solver::print_profile();
    }
}
