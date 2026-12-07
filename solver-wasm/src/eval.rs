//! Seven-card hand evaluator: a port of `evalCards` in public/js/core.js, returning the same integers.
//! Cards are `rank * 4 + suit` (rank 0 = deuce … 12 = ace). The score's category is in bits 20–23; higher wins.

const fn build_popc() -> [u8; 8192] {
    let mut t = [0u8; 8192];
    let mut m = 0;
    while m < 8192 {
        t[m] = (m as u32).count_ones() as u8;
        m += 1;
    }
    t
}

/// The highest rank of a five-card straight in a rank mask (3 for the wheel), or -1.
const fn build_str() -> [i8; 8192] {
    let mut t = [-1i8; 8192];
    let mut m = 0;
    while m < 8192 {
        let mut h = 12i32;
        while h >= 4 {
            let need = 31u32 << (h - 4);
            if (m as u32 & need) == need {
                t[m] = h as i8;
                break;
            }
            h -= 1;
        }
        if t[m] < 0 && (m as u32 & 0x100F) == 0x100F {
            t[m] = 3;
        }
        m += 1;
    }
    t
}

static POPC: [u8; 8192] = build_popc();
static STR: [i8; 8192] = build_str();

#[inline]
fn hb(m: u32) -> i32 {
    31 - m.leading_zeros() as i32
}

#[inline]
fn top5(mut m: u32) -> u32 {
    while POPC[m as usize] > 5 {
        m &= m - 1;
    }
    m
}

/// The score of the best five-card hand among `cs` (five to seven cards).
pub fn eval(cs: &[u8]) -> i32 {
    let mut ms = [0u32; 4];
    let mut cnt = [0u8; 13];
    let mut all = 0u32;
    for &c in cs {
        let r = (c >> 2) as usize;
        let b = 1u32 << r;
        ms[(c & 3) as usize] |= b;
        cnt[r] += 1;
        all |= b;
    }
    let mut fm = 0u32;
    for &m in &ms {
        if POPC[m as usize] >= 5 {
            fm = m;
            break;
        }
    }
    if fm != 0 {
        let s = STR[fm as usize];
        if s >= 0 {
            return 0x80_0000 | s as i32;
        }
    }
    let (mut q, mut t, mut t2, mut p, mut p2) = (-1i32, -1i32, -1i32, -1i32, -1i32);
    for r in (0..13).rev() {
        match cnt[r] {
            4 => q = r as i32,
            3 => {
                if t < 0 {
                    t = r as i32
                } else if t2 < 0 {
                    t2 = r as i32
                }
            }
            2 => {
                if p < 0 {
                    p = r as i32
                } else if p2 < 0 {
                    p2 = r as i32
                }
            }
            _ => {}
        }
    }
    if q >= 0 {
        return 0x70_0000 | (q << 4) | hb(all & !(1 << q));
    }
    if t >= 0 && (p >= 0 || t2 >= 0) {
        return 0x60_0000 | (t << 4) | p.max(t2);
    }
    if fm != 0 {
        return 0x50_0000 | top5(fm) as i32;
    }
    let s = STR[all as usize];
    if s >= 0 {
        return 0x40_0000 | s as i32;
    }
    if t >= 0 {
        let mut m = all & !(1 << t);
        let k1 = hb(m);
        m &= !(1 << k1);
        return 0x30_0000 | (t << 8) | (k1 << 4) | hb(m);
    }
    if p >= 0 && p2 >= 0 {
        return 0x20_0000 | (p << 8) | (p2 << 4) | hb(all & !(1 << p) & !(1 << p2));
    }
    if p >= 0 {
        let mut m = all & !(1 << p);
        let k1 = hb(m);
        m &= !(1 << k1);
        let k2 = hb(m);
        m &= !(1 << k2);
        return 0x10_0000 | (p << 12) | (k1 << 8) | (k2 << 4) | hb(m);
    }
    top5(all) as i32
}

#[cfg(test)]
mod tests {
    use super::eval;
    const fn c(rank: u8, suit: u8) -> u8 {
        rank * 4 + suit
    }

    #[test]
    fn categories_rank_in_order() {
        let royal = [c(12, 0), c(11, 0), c(10, 0), c(9, 0), c(8, 0), c(0, 1), c(1, 2)];
        let quads = [c(5, 0), c(5, 1), c(5, 2), c(5, 3), c(12, 0), c(0, 1), c(1, 2)];
        let boat = [c(5, 0), c(5, 1), c(5, 2), c(9, 3), c(9, 0), c(0, 1), c(1, 2)];
        let flush = [c(12, 0), c(9, 0), c(6, 0), c(3, 0), c(1, 0), c(0, 1), c(11, 2)];
        let wheel = [c(12, 0), c(0, 1), c(1, 2), c(2, 3), c(3, 0), c(8, 1), c(10, 2)];
        let trips = [c(5, 0), c(5, 1), c(5, 2), c(9, 3), c(11, 0), c(0, 1), c(1, 2)];
        let two_pair = [c(5, 0), c(5, 1), c(9, 2), c(9, 3), c(11, 0), c(0, 1), c(1, 2)];
        let pair = [c(5, 0), c(5, 1), c(9, 2), c(7, 3), c(11, 0), c(0, 1), c(1, 2)];
        let high = [c(5, 0), c(3, 1), c(9, 2), c(7, 3), c(11, 0), c(0, 1), c(1, 2)];
        let s: Vec<i32> = [royal, quads, boat, flush, wheel, trips, two_pair, pair, high].iter().map(|h| eval(h)).collect();
        for w in s.windows(2) {
            assert!(w[0] > w[1], "{:x} should beat {:x}", w[0], w[1]);
        }
        assert_eq!(s[0], 0x80_0000 | 12);
        assert_eq!(s[4], 0x40_0000 | 3);
    }

    #[test]
    fn kickers_and_board_plays() {
        // the board plays a straight for both: a tie
        let board = [c(8, 0), c(7, 1), c(6, 2), c(5, 3), c(4, 0)];
        let a = [board[0], board[1], board[2], board[3], board[4], c(0, 1), c(1, 2)];
        let b = [board[0], board[1], board[2], board[3], board[4], c(0, 2), c(1, 3)];
        assert_eq!(eval(&a), eval(&b));
        // a better kicker wins
        let k1 = [c(12, 0), c(12, 1), c(9, 2), c(7, 3), c(2, 0), c(11, 1), c(0, 2)];
        let k2 = [c(12, 0), c(12, 1), c(9, 2), c(7, 3), c(2, 0), c(10, 1), c(0, 2)];
        assert!(eval(&k1) > eval(&k2));
    }
}
