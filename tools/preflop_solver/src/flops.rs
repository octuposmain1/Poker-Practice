//! A deterministic weighted subset of the 1,755 strategically distinct (suit-isomorphic) flops.
//! The flops are split into strata by suit pattern (rainbow, two-tone, monotone), pairing and high card (K-A, T-Q,
//! 9 or lower). Each stratum gets flops in proportion to its share of the 22,100 flops (largest remainder, with at
//! least one paired, one monotone, one unpaired two-tone and one unpaired rainbow flop), picked at even steps of its
//! cumulative weight. Each chosen flop carries its stratum's weight over its count, so the weights sum to 1.
use std::collections::BTreeMap;

#[derive(Clone, Debug)]
pub struct Flop { pub cards: [u8; 3], pub weight: f64 }

const PERMS: [[u8; 4]; 24] = {
    let mut out = [[0u8; 4]; 24];
    let mut k = 0;
    let mut a = 0;
    while a < 4 { let mut b = 0; while b < 4 { let mut c = 0; while c < 4 { let mut d = 0; while d < 4 {
        if a != b && a != c && a != d && b != c && b != d && c != d { out[k] = [a, b, c, d]; k += 1; }
        d += 1; } c += 1; } b += 1; } a += 1; }
    out
};

fn sorted_desc(mut f: [u8; 3]) -> [u8; 3] { f.sort_unstable_by(|x, y| y.cmp(x)); f }

/// every canonical flop (the smallest suit relabelling, cards high to low) with the number of flops it stands for
pub fn canonical() -> Vec<([u8; 3], u32)> {
    let mut m: BTreeMap<[u8; 3], u32> = BTreeMap::new();
    for a in 0..52u8 { for b in 0..a { for c in 0..b {
        let mut best = [255u8; 3];
        for p in PERMS.iter() {
            let f = sorted_desc([a, b, c].map(|x| (x & !3) | p[(x & 3) as usize]));
            if f < best { best = f; }
        }
        *m.entry(best).or_insert(0) += 1;
    } } }
    m.into_iter().collect()
}

pub fn suit_pattern(f: &[u8; 3]) -> u8 {
    let s: std::collections::BTreeSet<u8> = f.iter().map(|x| x & 3).collect();
    match s.len() { 3 => 0, 2 => 1, _ => 2 } // 0 rainbow, 1 two-tone, 2 monotone
}
pub fn is_paired(f: &[u8; 3]) -> bool { let r = f.map(|x| x >> 2); r[0] == r[1] || r[1] == r[2] || r[0] == r[2] }
fn high_group(f: &[u8; 3]) -> u8 { let h = f.iter().map(|x| x >> 2).max().unwrap(); if h >= 11 { 0 } else if h >= 8 { 1 } else { 2 } }

pub fn subset(n: usize) -> Vec<Flop> {
    assert!(n >= 4, "a flop subset needs at least 4 flops");
    let all = canonical();
    let total: f64 = all.iter().map(|x| x.1 as f64).sum();
    // strata
    let mut strata: BTreeMap<(u8, bool, u8), Vec<([u8; 3], u32)>> = BTreeMap::new();
    for &(f, w) in &all { strata.entry((suit_pattern(&f), is_paired(&f), high_group(&f))).or_default().push((f, w)); }
    let keys: Vec<_> = strata.keys().cloned().collect();
    let sw: Vec<f64> = keys.iter().map(|k| strata[k].iter().map(|x| x.1 as f64).sum::<f64>() / total).collect();
    let mut cnt = vec![0usize; keys.len()];
    // one flop for each required texture, in its heaviest stratum
    let kinds: [fn(&(u8, bool, u8)) -> bool; 4] = [|k| k.1, |k| k.0 == 2, |k| k.0 == 1 && !k.1, |k| k.0 == 0 && !k.1];
    for kind in kinds.iter() {
        let best = (0..keys.len()).filter(|&i| kind(&keys[i])).max_by(|&i, &j| sw[i].partial_cmp(&sw[j]).unwrap().then(j.cmp(&i))).unwrap();
        if !(0..keys.len()).any(|i| cnt[i] > 0 && kind(&keys[i])) { cnt[best] += 1; }
    }
    // the rest by largest remainder against n * weight
    let left = n - cnt.iter().sum::<usize>();
    let want: Vec<f64> = (0..keys.len()).map(|i| (n as f64 * sw[i] - cnt[i] as f64).max(0.0)).collect();
    let ws: f64 = want.iter().sum();
    let share: Vec<f64> = want.iter().map(|w| if ws > 0.0 { w / ws * left as f64 } else { 0.0 }).collect();
    let mut add: Vec<usize> = share.iter().map(|s| s.floor() as usize).collect();
    let mut rem = left - add.iter().sum::<usize>();
    let mut order: Vec<usize> = (0..keys.len()).collect();
    order.sort_by(|&i, &j| (share[j] - share[j].floor()).partial_cmp(&(share[i] - share[i].floor())).unwrap().then(i.cmp(&j)));
    for &i in &order { if rem == 0 { break; } add[i] += 1; rem -= 1; }
    for i in 0..keys.len() { cnt[i] += add[i]; }
    // cap at the stratum's size, moving any excess to the heaviest strata with room
    for i in 0..keys.len() {
        let size = strata[&keys[i]].len();
        while cnt[i] > size {
            cnt[i] -= 1;
            let j = (0..keys.len()).filter(|&j| cnt[j] < strata[&keys[j]].len()).max_by(|&a, &b| sw[a].partial_cmp(&sw[b]).unwrap()).unwrap();
            cnt[j] += 1;
        }
    }
    // a stratum left without a flop hands its weight to the nearest kept one (same suits and pairing, then same suits)
    let mut sw2 = sw.clone();
    for i in 0..keys.len() {
        if cnt[i] > 0 { continue; }
        let k = keys[i];
        let near = (0..keys.len()).filter(|&j| cnt[j] > 0).min_by_key(|&j| {
            let kj = keys[j];
            (if kj.0 == k.0 && kj.1 == k.1 { 0 } else if kj.0 == k.0 { 10 } else { 100 }) + (kj.2 as i32 - k.2 as i32).abs()
        }).unwrap();
        sw2[near] += sw[i]; sw2[i] = 0.0;
    }
    let sw0 = sw.clone();
    let sw = sw2;
    let mut out = Vec::with_capacity(n);
    for (i, k) in keys.iter().enumerate() {
        let c = cnt[i];
        if c == 0 { continue; }
        let mem = &strata[k]; // already in canonical (sorted) order
        let tot: f64 = mem.iter().map(|x| x.1 as f64).sum();
        let mut taken = vec![false; mem.len()];
        for q in 0..c {
            let target = (q as f64 + 0.5) / c as f64 * tot;
            let mut acc = 0.0; let mut pick = mem.len() - 1;
            for (m, x) in mem.iter().enumerate() { acc += x.1 as f64; if acc >= target { pick = m; break; } }
            while taken[pick] { pick = (pick + 1) % mem.len(); }
            taken[pick] = true;
            out.push(Flop { cards: mem[pick].0, weight: sw[i] / c as f64 });
        }
    }
    balance(&mut out, &keys, &sw0);
    out
}

/// Iterative proportional fitting of the weights: each rank must appear on the flop as often as on a random flop
/// (1 - C(48,3)/C(52,3) = 21.7%), and each stratum keep its true share. Without it a small subset over- or
/// under-represents single ranks, which biases every hand holding them (a check-down test showed 55 off by 3 points).
fn balance(out: &mut [Flop], keys: &[(u8, bool, u8)], sw: &[f64]) {
    let hit = 1.0 - (48.0 * 47.0 * 46.0) / (52.0 * 51.0 * 50.0);
    let has = |f: &Flop, r: u8| f.cards.iter().any(|c| c >> 2 == r);
    let key = |f: &Flop| (suit_pattern(&f.cards), is_paired(&f.cards), high_group(&f.cards));
    // the stratum of each flop, merged like the weights were (a stratum without flops counts in the nearest kept one)
    let st: Vec<usize> = out.iter().map(|f| keys.iter().position(|k| *k == key(f)).unwrap()).collect();
    let mut target = vec![0.0; keys.len()];
    for (i, _) in out.iter().enumerate() { target[st[i]] = 0.0; }
    let kept: Vec<usize> = { let mut v = st.clone(); v.sort(); v.dedup(); v };
    let cur: Vec<f64> = kept.iter().map(|&k| out.iter().zip(&st).filter(|x| *x.1 == k).map(|x| x.0.weight).sum()).collect();
    for (j, &k) in kept.iter().enumerate() { target[k] = cur[j]; }
    let _ = sw;
    for _ in 0..500 {
        for r in 0..13u8 {
            let m: f64 = out.iter().filter(|f| has(f, r)).map(|f| f.weight).sum();
            let tot: f64 = out.iter().map(|f| f.weight).sum();
            if m <= 0.0 { continue; }
            let up = hit * tot / m; let down = (1.0 - hit) * tot / (tot - m);
            for f in out.iter_mut() { f.weight *= if has(f, r) { up.sqrt() } else { down.sqrt() }; }
        }
        for &k in &kept {
            let m: f64 = out.iter().zip(&st).filter(|x| *x.1 == k).map(|x| x.0.weight).sum();
            for (f, &sk) in out.iter_mut().zip(&st) { if sk == k { f.weight *= target[k] / m; } }
        }
    }
    let s: f64 = out.iter().map(|f| f.weight).sum();
    for f in out.iter_mut() { f.weight /= s; }
}
