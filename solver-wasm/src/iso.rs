//! Exact suit isomorphism for chance nodes.
//!
//! A suit permutation σ that maps the board onto itself and leaves both players' weights unchanged
//! (w(σh) = w(h) for every hand h) maps the subgame after a dealt card c onto the subgame after σ(c): every
//! information set, regret and value is carried over by relabelling the hands. DCFR started from symmetric inputs
//! stays symmetric, so solving one representative card per orbit and copying its values through σ to the other
//! members gives the same iterates as solving every card. Nothing is approximated: a permutation is used only when
//! the board and both weight vectors are invariant under it.

/// A permutation of the four suits: `perm[s]` is the image of suit `s`.
pub type SuitPerm = [u8; 4];

#[inline]
pub fn apply(card: u8, perm: &SuitPerm) -> u8 {
    (card & !3) | perm[(card & 3) as usize]
}

/// All 24 permutations of the four suits, the identity first.
pub fn all_perms() -> Vec<SuitPerm> {
    let mut out = Vec::with_capacity(24);
    for a in 0..4u8 {
        for b in 0..4u8 {
            for c in 0..4u8 {
                for d in 0..4u8 {
                    if a != b && a != c && a != d && b != c && b != d && c != d {
                        out.push([a, b, c, d]);
                    }
                }
            }
        }
    }
    out
}

#[inline]
pub fn pair_key(a: u8, b: u8) -> usize {
    let (lo, hi) = if a < b { (a, b) } else { (b, a) };
    lo as usize * 52 + hi as usize
}

/// The permutations that fix the board as a set and both weight tables. `weights[p][pair_key(a, b)]` is player p's
/// weight on the hand {a, b} (0 for hands not listed). Weights count as equal within a relative 1e-9 of the largest.
pub fn symmetry_group(board: &[u8], weights: &[Vec<f64>; 2]) -> Vec<SuitPerm> {
    let mut on_board = [false; 52];
    for &c in board {
        on_board[c as usize] = true;
    }
    let tol: [f64; 2] = [0, 1].map(|p| weights[p].iter().fold(0.0f64, |m, &x| m.max(x.abs())) * 1e-9);
    let mut out = Vec::new();
    'perm: for perm in all_perms() {
        for &c in board {
            if !on_board[apply(c, &perm) as usize] {
                continue 'perm;
            }
        }
        for a in 0..52u8 {
            if on_board[a as usize] {
                continue;
            }
            for b in (a + 1)..52u8 {
                if on_board[b as usize] {
                    continue;
                }
                let k = pair_key(a, b);
                let k2 = pair_key(apply(a, &perm), apply(b, &perm));
                for p in 0..2 {
                    if (weights[p][k] - weights[p][k2]).abs() > tol[p] {
                        continue 'perm;
                    }
                }
            }
        }
        out.push(perm);
    }
    out
}

/// One orbit of dealt cards under the group: the representative (the lowest card) and, for each other member, a
/// permutation that maps the representative onto it.
pub struct Orbit {
    pub rep: u8,
    pub members: Vec<(u8, SuitPerm)>,
}

/// The orbits of the cards not on the board. With only the identity in `group`, every card is its own orbit.
pub fn card_orbits(board: &[u8], group: &[SuitPerm]) -> Vec<Orbit> {
    let mut on_board = [false; 52];
    for &c in board {
        on_board[c as usize] = true;
    }
    let mut seen = [false; 52];
    let mut out = Vec::new();
    for c in 0..52u8 {
        if on_board[c as usize] || seen[c as usize] {
            continue;
        }
        seen[c as usize] = true;
        let mut members = Vec::new();
        for perm in group {
            let d = apply(c, perm);
            if !seen[d as usize] {
                seen[d as usize] = true;
                members.push((d, *perm));
            }
        }
        out.push(Orbit { rep: c, members });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uniform(board: &[u8]) -> [Vec<f64>; 2] {
        let mut w = vec![0.0; 52 * 52];
        for a in 0..52u8 {
            for b in (a + 1)..52u8 {
                if !board.contains(&a) && !board.contains(&b) {
                    w[pair_key(a, b)] = 1.0;
                }
            }
        }
        [w.clone(), w]
    }

    #[test]
    fn monotone_and_two_tone_turns() {
        // monotone turn (all spades = suit 0): hearts, diamonds and clubs are interchangeable
        let mono = [12 * 4, 9 * 4, 5 * 4, 2 * 4];
        let g = symmetry_group(&mono, &uniform(&mono));
        assert_eq!(g.len(), 6);
        let o = card_orbits(&mono, &g);
        assert_eq!(o.len(), 9 + 13); // nine spades left, thirteen ranks of the other three suits
        // two-tone turn: two suits absent, they swap
        let two = [12 * 4, 9 * 4, 5 * 4 + 1, 2 * 4 + 1];
        let g2 = symmetry_group(&two, &uniform(&two));
        assert_eq!(g2.len(), 2);
        assert_eq!(card_orbits(&two, &g2).len(), 48 - 13);
        // rainbow with distinct ranks: nothing to merge
        let rb = [12 * 4, 9 * 4 + 1, 5 * 4 + 2, 2 * 4 + 3];
        assert_eq!(symmetry_group(&rb, &uniform(&rb)).len(), 1);
    }

    #[test]
    fn asymmetric_weights_break_the_symmetry() {
        let two = [12 * 4, 9 * 4, 5 * 4 + 1, 2 * 4 + 1];
        let mut w = uniform(&two);
        w[0][pair_key(3 * 4 + 2, 7 * 4 + 2)] = 0.5; // one diamond hand weighted differently
        assert_eq!(symmetry_group(&two, &w).len(), 1);
    }
}
