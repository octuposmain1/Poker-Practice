//! Exact preflop all-in equities for the 169 hand classes, by enumerating every five-card board.
//!
//!   cargo run --release --example exact_equity -- OUT.json
//!
//! Every board is reduced to its suit-isomorphism class (a suit permutation maps a board's pairs of hands onto another
//! board's, class for class), so 134,459 boards stand for all 2,598,960. On each, every pair of card-disjoint hands is
//! compared once. OUT.json holds `eq` (169 x 169, row = the hand's class, column = the opponent's, ties count half)
//! and `pairs` (card-disjoint combo pairs per pair of classes: unordered within a class, so the diagonal is half of
//! PAIR_CNT's ordered count). Classes are numbered as `classOf` in public/js/core.js. Uses every hardware thread.
use solver_wasm::eval::eval;
use std::collections::HashMap;
use std::time::Instant;

const NCL: usize = 169;

fn class_of(a: u8, b: u8) -> usize {
    let (ra, rb) = ((a >> 2) as usize, (b >> 2) as usize);
    let (hi, lo) = (ra.max(rb), ra.min(rb));
    let (i, j) = (12 - hi, 12 - lo);
    if hi == lo {
        i * 13 + i
    } else if (a & 3) == (b & 3) {
        i * 13 + j
    } else {
        j * 13 + i
    }
}

fn perms() -> Vec<[u8; 4]> {
    let mut out = Vec::new();
    for a in 0..4u8 {
        for b in 0..4u8 {
            for c in 0..4u8 {
                for d in 0..4u8 {
                    let p = [a, b, c, d];
                    if (0..4).all(|x| (0..4).all(|y| x == y || p[x] != p[y])) {
                        out.push(p);
                    }
                }
            }
        }
    }
    out
}

fn pack(cs: &mut [u8; 5]) -> u32 {
    cs.sort_unstable();
    cs.iter().fold(0u32, |k, &c| (k << 6) | c as u32)
}

fn main() {
    let out = std::env::args().nth(1).expect("usage: exact_equity OUT.json");
    let t0 = Instant::now();
    // the suit-isomorphism classes of all five-card boards, with their sizes
    let ps = perms();
    let mut boards: HashMap<u32, u64> = HashMap::new();
    let mut all = 0u64;
    for a in 0..52u8 {
        for b in a + 1..52 {
            for c in b + 1..52 {
                for d in c + 1..52 {
                    for e in d + 1..52 {
                        all += 1;
                        let mut best = u32::MAX;
                        for p in &ps {
                            let mut m = [a, b, c, d, e].map(|x| (x & !3) | p[(x & 3) as usize]);
                            best = best.min(pack(&mut m));
                        }
                        *boards.entry(best).or_insert(0) += 1;
                    }
                }
            }
        }
    }
    let list: Vec<(u32, u64)> = boards.into_iter().collect();
    let combos: Vec<(u8, u8)> = (0..52u8).rev().flat_map(|a| (0..a).rev().map(move |b| (a, b))).collect();
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let chunk = (list.len() + threads - 1) / threads;
    // win[i][j]: hand of class i beats hand of class j; tie[i][j] (symmetric): they split
    let parts: Vec<(Vec<u64>, Vec<u64>)> = std::thread::scope(|s| {
        let hs: Vec<_> = list
            .chunks(chunk)
            .map(|part| {
                let combos = &combos;
                s.spawn(move || {
                    let mut win = vec![0u64; NCL * NCL];
                    let mut tie = vec![0u64; NCL * NCL];
                    let (mut rank, mut mask, mut cls) = (Vec::with_capacity(1081), Vec::with_capacity(1081), Vec::with_capacity(1081));
                    for &(key, w) in part {
                        let bd: Vec<u8> = (0..5).map(|k| ((key >> (6 * (4 - k))) & 63) as u8).collect();
                        let bm = bd.iter().fold(0u64, |m, &c| m | 1u64 << c);
                        rank.clear();
                        mask.clear();
                        cls.clear();
                        for &(a, b) in combos {
                            let m = 1u64 << a | 1u64 << b;
                            if m & bm != 0 {
                                continue;
                            }
                            rank.push(eval(&[a, b, bd[0], bd[1], bd[2], bd[3], bd[4]]));
                            mask.push(m);
                            cls.push(class_of(a, b));
                        }
                        let n = rank.len();
                        for i in 0..n {
                            let (ri, mi, ci) = (rank[i], mask[i], cls[i]);
                            for j in i + 1..n {
                                if mi & mask[j] != 0 {
                                    continue;
                                }
                                let (rj, cj) = (rank[j], cls[j]);
                                if ri > rj {
                                    win[ci * NCL + cj] += w;
                                } else if rj > ri {
                                    win[cj * NCL + ci] += w;
                                } else {
                                    tie[ci * NCL + cj] += w;
                                    if ci != cj {
                                        tie[cj * NCL + ci] += w;
                                    }
                                }
                            }
                        }
                    }
                    (win, tie)
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let (mut win, mut tie) = (vec![0u64; NCL * NCL], vec![0u64; NCL * NCL]);
    for (w, t) in parts {
        for k in 0..NCL * NCL {
            win[k] += w[k];
            tie[k] += t[k];
        }
    }
    // every card-disjoint pair of hands meets C(48,5) boards
    let per_pair = 1_712_304u64;
    let mut eq = vec![0f64; NCL * NCL];
    let mut pairs = vec![0u64; NCL * NCL];
    for i in 0..NCL {
        for j in 0..NCL {
            let k = i * NCL + j;
            let tot = if i == j { win[k] + tie[k] } else { win[k] + win[j * NCL + i] + tie[k] };
            assert!(tot % per_pair == 0, "class pair {} {}: {} boards is not a multiple of C(48,5)", i, j, tot);
            pairs[k] = tot / per_pair;
            eq[k] = if i == j { 0.5 } else { (win[k] as f64 + tie[k] as f64 / 2.0) / tot as f64 };
        }
    }
    let ms = t0.elapsed().as_millis();
    let js = format!(
        "{{\"boards\":{},\"classes\":{},\"threads\":{},\"ms\":{},\"eq\":[{}],\"pairs\":[{}]}}\n",
        all,
        list.len(),
        threads,
        ms,
        eq.iter().map(|x| format!("{:.10}", x)).collect::<Vec<_>>().join(","),
        pairs.iter().map(|x| x.to_string()).collect::<Vec<_>>().join(",")
    );
    std::fs::write(&out, js).expect("write OUT.json");
    println!("{} boards in {} isomorphism classes, {} threads, {:.1} s -> {}", all, list.len(), threads, ms as f64 / 1000.0, out);
}
