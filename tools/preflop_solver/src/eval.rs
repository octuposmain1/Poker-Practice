//! A clean-room 5-7 card hand evaluator: a u32 where a larger value is a better hand.
//! Category in bits 20+ (0 high card .. 8 straight flush), then up to five ranks, four bits each.

#[inline]
fn straight_hi(m: u16) -> Option<u32> {
    for h in (4..13).rev() {
        let w = 0x1Fu16 << (h - 4);
        if m & w == w { return Some(h as u32); }
    }
    if m & 0x100F == 0x100F { Some(3) } else { None }
}

#[inline]
fn top(m: u16, n: usize, skip: u16) -> u32 {
    let mut v = 0u32; let mut k = 0;
    for r in (0..13).rev() {
        if k == n { break; }
        if m & (1 << r) != 0 && skip & (1 << r) == 0 { v = (v << 4) | r as u32; k += 1; }
    }
    v << (4 * (5 - n))
}

pub fn eval(cards: &[u8]) -> u32 {
    let mut cnt = [0u8; 13];
    let mut sm = [0u16; 4];
    let mut all = 0u16;
    for &c in cards {
        let r = (c >> 2) as usize;
        cnt[r] += 1; sm[(c & 3) as usize] |= 1 << r; all |= 1 << r;
    }
    for s in 0..4 {
        if sm[s].count_ones() >= 5 {
            if let Some(h) = straight_hi(sm[s]) { return (8 << 20) | (h << 16); }
            return (5 << 20) | top(sm[s], 5, 0);
        }
    }
    let (mut quad, mut t1, mut t2, mut p1, mut p2) = (-1i32, -1i32, -1i32, -1i32, -1i32);
    for r in (0..13).rev() {
        match cnt[r] {
            4 => quad = r as i32,
            3 => if t1 < 0 { t1 = r as i32 } else if t2 < 0 { t2 = r as i32 },
            2 => if p1 < 0 { p1 = r as i32 } else if p2 < 0 { p2 = r as i32 },
            _ => {}
        }
    }
    if quad >= 0 {
        return (7 << 20) | ((quad as u32) << 16) | (top(all, 1, 1 << quad) >> 4);
    }
    if t1 >= 0 && (t2 >= 0 || p1 >= 0) {
        let p = t2.max(p1);
        return (6 << 20) | ((t1 as u32) << 16) | ((p as u32) << 12);
    }
    if let Some(h) = straight_hi(all) { return (4 << 20) | (h << 16); }
    if t1 >= 0 { return (3 << 20) | ((t1 as u32) << 16) | (top(all, 2, 1 << t1) >> 4); }
    if p1 >= 0 && p2 >= 0 {
        return (2 << 20) | ((p1 as u32) << 16) | ((p2 as u32) << 12) | (top(all, 1, (1 << p1) | (1 << p2)) >> 8);
    }
    if p1 >= 0 { return (1 << 20) | ((p1 as u32) << 16) | (top(all, 3, 1 << p1) >> 4); }
    top(all, 5, 0)
}

pub fn category(v: u32) -> u32 { v >> 20 }
