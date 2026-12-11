//! Cards, the 1,326 two-card combos and the 169 hand classes, in public/js/core.js's exact order:
//! card = rank * 4 + suit (rank 0 = deuce .. 12 = ace, suits "shdc"); combo k enumerates a = 51..0, b = a-1..0;
//! class id = i * 13 + j with i = 12 - high rank, j = 12 - low rank (pairs on the diagonal, suited above it).
use std::sync::OnceLock;

pub const NC: usize = 1326;
pub const NCL: usize = 169;
pub const RANKS: &[u8; 13] = b"23456789TJQKA";
pub const SUITS: &[u8; 4] = b"shdc";

#[inline]
pub fn rank(c: u8) -> u8 { c >> 2 }
#[inline]
pub fn suit(c: u8) -> u8 { c & 3 }

pub fn class_of(a: u8, b: u8) -> usize {
    let (ra, rb) = (rank(a) as usize, rank(b) as usize);
    let (hi, lo) = (ra.max(rb), ra.min(rb));
    let (i, j) = (12 - hi, 12 - lo);
    if hi == lo { i * 13 + i } else if suit(a) == suit(b) { i * 13 + j } else { j * 13 + i }
}

pub fn class_name(id: usize) -> String {
    let (i, j) = (id / 13, id % 13);
    let r = |x: usize| RANKS[12 - x] as char;
    if i == j { format!("{}{}", r(i), r(i)) } else if i < j { format!("{}{}s", r(i), r(j)) } else { format!("{}{}o", r(j), r(i)) }
}

pub fn parse_class(s: &str) -> Option<usize> {
    let s = s.trim().to_ascii_uppercase();
    let b = s.as_bytes();
    if b.len() < 2 || b.len() > 3 { return None; }
    let ra = RANKS.iter().position(|&x| x == b[0])?;
    let rb = RANKS.iter().position(|&x| x == b[1])?;
    let (a, c) = (ra.max(rb), ra.min(rb));
    let (i, j) = (12 - a, 12 - c);
    match (a == c, b.get(2)) {
        (true, None) => Some(i * 13 + i),
        (false, Some(b'S')) => Some(i * 13 + j),
        (false, Some(b'O')) => Some(j * 13 + i),
        _ => None,
    }
}

pub fn class_size(id: usize) -> usize { let (i, j) = (id / 13, id % 13); if i == j { 6 } else if i < j { 4 } else { 12 } }

pub fn card_str(c: u8) -> String { format!("{}{}", RANKS[rank(c) as usize] as char, SUITS[suit(c) as usize] as char) }

pub fn parse_card(s: &str) -> Option<u8> {
    let b = s.as_bytes();
    if b.len() != 2 { return None; }
    let r = RANKS.iter().position(|&x| x == b[0].to_ascii_uppercase())?;
    let su = SUITS.iter().position(|&x| x == b[1].to_ascii_lowercase())?;
    Some((r * 4 + su) as u8)
}

pub struct Combos {
    pub a: Vec<u8>,
    pub b: Vec<u8>,
    pub cls: Vec<u16>,
    pub mask: Vec<u64>,
    /// combos of each class
    pub of_class: Vec<Vec<u16>>,
}

pub fn combos() -> &'static Combos {
    static C: OnceLock<Combos> = OnceLock::new();
    C.get_or_init(|| {
        let (mut a, mut b, mut cls, mut mask) = (Vec::with_capacity(NC), Vec::with_capacity(NC), Vec::with_capacity(NC), Vec::with_capacity(NC));
        let mut of_class = vec![Vec::new(); NCL];
        for x in (0..52u8).rev() {
            for y in (0..x).rev() {
                let k = a.len();
                a.push(x); b.push(y);
                let c = class_of(x, y);
                cls.push(c as u16); mask.push((1u64 << x) | (1u64 << y));
                of_class[c].push(k as u16);
            }
        }
        Combos { a, b, cls, mask, of_class }
    })
}

/// a small deterministic generator (SplitMix64): the same seed gives the same stream on every machine and thread count
#[derive(Clone)]
pub struct Rng(pub u64);
impl Rng {
    pub fn new(seed: u64) -> Self { Rng(seed ^ 0x9E37_79B9_7F4A_7C15) }
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    pub fn f64(&mut self) -> f64 { (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64 }
    pub fn below(&mut self, n: usize) -> usize { (self.f64() * n as f64) as usize % n.max(1) }
}
