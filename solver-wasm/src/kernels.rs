//! Vector kernels. With the `simd128` target feature they run 4-wide on wasm `v128`; otherwise on `[f32; 4]` lanes
//! (which native compilers vectorize on their own). The two paths compute the same operations in the same order.

use crate::game::Deal;

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod f4 {
    use core::arch::wasm32::*;

    #[derive(Clone, Copy)]
    pub struct F4(pub v128);

    impl F4 {
        #[inline(always)]
        pub fn zero() -> F4 {
            F4(f32x4_splat(0.0))
        }
        #[inline(always)]
        pub fn splat(x: f32) -> F4 {
            F4(f32x4_splat(x))
        }
        /// # Safety
        /// `p` must point to four readable `f32`.
        #[inline(always)]
        pub unsafe fn ld(p: *const f32) -> F4 {
            F4(v128_load(p as *const v128))
        }
        /// # Safety
        /// `p` must point to four writable `f32`.
        #[inline(always)]
        pub unsafe fn st(self, p: *mut f32) {
            v128_store(p as *mut v128, self.0)
        }
        #[inline(always)]
        pub fn add(self, o: F4) -> F4 {
            F4(f32x4_add(self.0, o.0))
        }
        #[inline(always)]
        pub fn sub(self, o: F4) -> F4 {
            F4(f32x4_sub(self.0, o.0))
        }
        #[inline(always)]
        pub fn mul(self, o: F4) -> F4 {
            F4(f32x4_mul(self.0, o.0))
        }
        #[inline(always)]
        pub fn div(self, o: F4) -> F4 {
            F4(f32x4_div(self.0, o.0))
        }
        // pmax / pmin: plain x86 maxps / minps (f32x4_max / min must also order NaN and ±0, which costs a long sequence)
        #[inline(always)]
        pub fn max0(self) -> F4 {
            F4(f32x4_pmax(self.0, f32x4_splat(0.0)))
        }
        #[inline(always)]
        pub fn abs(self) -> F4 {
            F4(f32x4_abs(self.0))
        }
        #[inline(always)]
        pub fn min0(self) -> F4 {
            F4(f32x4_pmin(self.0, f32x4_splat(0.0)))
        }
        #[inline(always)]
        pub fn max(self, o: F4) -> F4 {
            F4(f32x4_pmax(self.0, o.0))
        }
        /// lanes where self > 0 take `a`, the others `b`
        #[inline(always)]
        pub fn pos_select(self, a: F4, b: F4) -> F4 {
            F4(v128_bitselect(a.0, b.0, f32x4_gt(self.0, f32x4_splat(0.0))))
        }
        #[inline(always)]
        pub fn hmax(self) -> f32 {
            let v = self.0;
            f32x4_extract_lane::<0>(v).max(f32x4_extract_lane::<1>(v)).max(f32x4_extract_lane::<2>(v).max(f32x4_extract_lane::<3>(v)))
        }
        /// 4×4 transpose: row r of the result holds lane r of a, b, c, d
        #[inline(always)]
        pub fn transpose(a: F4, b: F4, c: F4, d: F4) -> [F4; 4] {
            let t0 = i32x4_shuffle::<0, 4, 1, 5>(a.0, b.0);
            let t1 = i32x4_shuffle::<2, 6, 3, 7>(a.0, b.0);
            let t2 = i32x4_shuffle::<0, 4, 1, 5>(c.0, d.0);
            let t3 = i32x4_shuffle::<2, 6, 3, 7>(c.0, d.0);
            [
                F4(i32x4_shuffle::<0, 1, 4, 5>(t0, t2)),
                F4(i32x4_shuffle::<2, 3, 6, 7>(t0, t2)),
                F4(i32x4_shuffle::<0, 1, 4, 5>(t1, t3)),
                F4(i32x4_shuffle::<2, 3, 6, 7>(t1, t3)),
            ]
        }
        /// # Safety
        /// `q` must point to eight readable `i16`. Returns the low and high four as `f32 · scale`.
        #[inline(always)]
        pub unsafe fn ld_i16x8(q: *const i16, scale: F4) -> (F4, F4) {
            let v = v128_load(q as *const v128);
            let lo = f32x4_convert_i32x4(i32x4_extend_low_i16x8(v));
            let hi = f32x4_convert_i32x4(i32x4_extend_high_i16x8(v));
            (F4(f32x4_mul(lo, scale.0)), F4(f32x4_mul(hi, scale.0)))
        }
        /// # Safety
        /// `q` must point to eight readable `u16`.
        #[inline(always)]
        pub unsafe fn ld_u16x8(q: *const u16, scale: F4) -> (F4, F4) {
            let v = v128_load(q as *const v128);
            let lo = f32x4_convert_u32x4(u32x4_extend_low_u16x8(v));
            let hi = f32x4_convert_u32x4(u32x4_extend_high_u16x8(v));
            (F4(f32x4_mul(lo, scale.0)), F4(f32x4_mul(hi, scale.0)))
        }
        /// # Safety
        /// `q` must point to eight writable `i16`. Rounds `x · inv` to the nearest integer, saturating.
        #[inline(always)]
        pub unsafe fn st_i16x8(q: *mut i16, lo: F4, hi: F4, inv: F4) {
            let a = i32x4_trunc_sat_f32x4(f32x4_nearest(f32x4_mul(lo.0, inv.0)));
            let b = i32x4_trunc_sat_f32x4(f32x4_nearest(f32x4_mul(hi.0, inv.0)));
            v128_store(q as *mut v128, i16x8_narrow_i32x4(a, b));
        }
        /// # Safety
        /// `q` must point to eight writable `u16`.
        #[inline(always)]
        pub unsafe fn st_u16x8(q: *mut u16, lo: F4, hi: F4, inv: F4) {
            let a = i32x4_trunc_sat_f32x4(f32x4_nearest(f32x4_mul(lo.0, inv.0)));
            let b = i32x4_trunc_sat_f32x4(f32x4_nearest(f32x4_mul(hi.0, inv.0)));
            v128_store(q as *mut v128, u16x8_narrow_i32x4(a, b));
        }
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
mod f4 {
    #[derive(Clone, Copy)]
    pub struct F4(pub [f32; 4]);

    #[inline(always)]
    fn map2(a: F4, b: F4, f: impl Fn(f32, f32) -> f32) -> F4 {
        F4([f(a.0[0], b.0[0]), f(a.0[1], b.0[1]), f(a.0[2], b.0[2]), f(a.0[3], b.0[3])])
    }
    #[inline(always)]
    fn round_sat(x: f32, lo: f32, hi: f32) -> i32 {
        // f32x4_nearest rounds half to even; trunc_sat clamps
        let r = x.round_ties_even();
        if r.is_nan() {
            0
        } else {
            r.clamp(lo, hi) as i32
        }
    }

    #[allow(clippy::should_implement_trait)] // named like the SIMD build's methods
    impl F4 {
        #[inline(always)]
        pub fn zero() -> F4 {
            F4([0.0; 4])
        }
        #[inline(always)]
        pub fn splat(x: f32) -> F4 {
            F4([x; 4])
        }
        /// # Safety
        /// `p` must point to four readable `f32`.
        #[inline(always)]
        pub unsafe fn ld(p: *const f32) -> F4 {
            F4([*p, *p.add(1), *p.add(2), *p.add(3)])
        }
        /// # Safety
        /// `p` must point to four writable `f32`.
        #[inline(always)]
        pub unsafe fn st(self, p: *mut f32) {
            for j in 0..4 {
                *p.add(j) = self.0[j];
            }
        }
        #[inline(always)]
        pub fn add(self, o: F4) -> F4 {
            map2(self, o, |a, b| a + b)
        }
        #[inline(always)]
        pub fn sub(self, o: F4) -> F4 {
            map2(self, o, |a, b| a - b)
        }
        #[inline(always)]
        pub fn mul(self, o: F4) -> F4 {
            map2(self, o, |a, b| a * b)
        }
        #[inline(always)]
        pub fn div(self, o: F4) -> F4 {
            map2(self, o, |a, b| a / b)
        }
        #[inline(always)]
        pub fn max0(self) -> F4 {
            F4(self.0.map(|a| a.max(0.0)))
        }
        #[inline(always)]
        pub fn abs(self) -> F4 {
            F4(self.0.map(f32::abs))
        }
        #[inline(always)]
        pub fn min0(self) -> F4 {
            F4(self.0.map(|a| a.min(0.0)))
        }
        #[inline(always)]
        pub fn max(self, o: F4) -> F4 {
            map2(self, o, f32::max)
        }
        #[inline(always)]
        pub fn pos_select(self, a: F4, b: F4) -> F4 {
            // branch-free (lanes take random signs): a mask from the comparison
            F4([0, 1, 2, 3].map(|j| {
                let m = 0u32.wrapping_sub((self.0[j] > 0.0) as u32);
                f32::from_bits((a.0[j].to_bits() & m) | (b.0[j].to_bits() & !m))
            }))
        }
        #[inline(always)]
        pub fn hmax(self) -> f32 {
            self.0[0].max(self.0[1]).max(self.0[2].max(self.0[3]))
        }
        #[inline(always)]
        pub fn transpose(a: F4, b: F4, c: F4, d: F4) -> [F4; 4] {
            [0, 1, 2, 3].map(|r| F4([a.0[r], b.0[r], c.0[r], d.0[r]]))
        }
        /// # Safety
        /// `q` must point to eight readable `i16`.
        #[inline(always)]
        pub unsafe fn ld_i16x8(q: *const i16, scale: F4) -> (F4, F4) {
            let s = scale.0[0];
            (F4([0, 1, 2, 3].map(|j| *q.add(j) as f32 * s)), F4([4, 5, 6, 7].map(|j| *q.add(j) as f32 * s)))
        }
        /// # Safety
        /// `q` must point to eight readable `u16`.
        #[inline(always)]
        pub unsafe fn ld_u16x8(q: *const u16, scale: F4) -> (F4, F4) {
            let s = scale.0[0];
            (F4([0, 1, 2, 3].map(|j| *q.add(j) as f32 * s)), F4([4, 5, 6, 7].map(|j| *q.add(j) as f32 * s)))
        }
        /// # Safety
        /// `q` must point to eight writable `i16`.
        #[inline(always)]
        pub unsafe fn st_i16x8(q: *mut i16, lo: F4, hi: F4, inv: F4) {
            for j in 0..4 {
                *q.add(j) = round_sat(lo.0[j] * inv.0[j], -32768.0, 32767.0) as i16;
                *q.add(j + 4) = round_sat(hi.0[j] * inv.0[j], -32768.0, 32767.0) as i16;
            }
        }
        /// # Safety
        /// `q` must point to eight writable `u16`.
        #[inline(always)]
        pub unsafe fn st_u16x8(q: *mut u16, lo: F4, hi: F4, inv: F4) {
            for j in 0..4 {
                *q.add(j) = round_sat(lo.0[j] * inv.0[j], 0.0, 65535.0) as u16;
                *q.add(j + 4) = round_sat(hi.0[j] * inv.0[j], 0.0, 65535.0) as u16;
            }
        }
    }
}

pub use f4::F4;

/// Whether this build runs the 4-wide wasm SIMD path.
pub const SIMD: bool = cfg!(all(target_arch = "wasm32", target_feature = "simd128"));

macro_rules! lanes {
    // for i in 0..n step 4 over full blocks, then the scalar tail
    ($n:expr, |$i:ident| $body:block, |$j:ident| $tail:block) => {{
        let n = $n;
        let mut $i = 0usize;
        while $i + 4 <= n {
            $body
            $i += 4;
        }
        let mut $j = $i;
        while $j < n {
            $tail
            $j += 1;
        }
    }};
}

/// dst = a ⊙ b
#[inline]
pub fn mul(dst: &mut [f32], a: &[f32], b: &[f32]) {
    let n = dst.len();
    assert!(a.len() >= n && b.len() >= n);
    let (d, a, b) = (dst.as_mut_ptr(), a.as_ptr(), b.as_ptr());
    unsafe {
        lanes!(n, |i| { F4::ld(a.add(i)).mul(F4::ld(b.add(i))).st(d.add(i)); }, |j| { *d.add(j) = *a.add(j) * *b.add(j); });
    }
}

/// dst += a ⊙ b
#[inline]
pub fn fma(dst: &mut [f32], a: &[f32], b: &[f32]) {
    let n = dst.len();
    assert!(a.len() >= n && b.len() >= n);
    let (d, a, b) = (dst.as_mut_ptr(), a.as_ptr(), b.as_ptr());
    unsafe {
        lanes!(n, |i| { F4::ld(d.add(i)).add(F4::ld(a.add(i)).mul(F4::ld(b.add(i)))).st(d.add(i)); }, |j| { *d.add(j) += *a.add(j) * *b.add(j); });
    }
}

/// dst += a
#[inline]
pub fn add(dst: &mut [f32], a: &[f32]) {
    let n = dst.len();
    assert!(a.len() >= n);
    let (d, a) = (dst.as_mut_ptr(), a.as_ptr());
    unsafe {
        lanes!(n, |i| { F4::ld(d.add(i)).add(F4::ld(a.add(i))).st(d.add(i)); }, |j| { *d.add(j) += *a.add(j); });
    }
}

/// dst = max(dst, a)
#[inline]
pub fn max_into(dst: &mut [f32], a: &[f32]) {
    let n = dst.len();
    assert!(a.len() >= n);
    let (d, a) = (dst.as_mut_ptr(), a.as_ptr());
    unsafe {
        lanes!(n, |i| { F4::ld(d.add(i)).max(F4::ld(a.add(i))).st(d.add(i)); }, |j| {
            let x = *a.add(j);
            if x > *d.add(j) {
                *d.add(j) = x;
            }
        });
    }
}

/// dst = x · a
#[inline]
pub fn scale(dst: &mut [f32], a: &[f32], x: f32) {
    let n = dst.len();
    assert!(a.len() >= n);
    let s = F4::splat(x);
    let (d, a) = (dst.as_mut_ptr(), a.as_ptr());
    unsafe {
        lanes!(n, |i| { F4::ld(a.add(i)).mul(s).st(d.add(i)); }, |j| { *d.add(j) = *a.add(j) * x; });
    }
}

/// dst = ca · a + cb · b + cc · c
#[inline]
pub fn lin3(dst: &mut [f32], a: &[f32], ca: f32, b: &[f32], cb: f32, c: &[f32], cc: f32) {
    let n = dst.len();
    assert!(a.len() >= n && b.len() >= n && c.len() >= n);
    let (sa, sb, sc) = (F4::splat(ca), F4::splat(cb), F4::splat(cc));
    let (d, a, b, c) = (dst.as_mut_ptr(), a.as_ptr(), b.as_ptr(), c.as_ptr());
    unsafe {
        lanes!(n, |i| {
            F4::ld(a.add(i)).mul(sa).add(F4::ld(b.add(i)).mul(sb)).add(F4::ld(c.add(i)).mul(sc)).st(d.add(i));
        }, |j| {
            *d.add(j) = *a.add(j) * ca + *b.add(j) * cb + *c.add(j) * cc;
        });
    }
}

/// Regret matching: k rows of n strategies from k rows of n regrets (`src` may equal `dst`). A hand with no positive
/// regret plays uniformly. `scr` (2n) is scratch: one reciprocal per hand instead of a division per entry.
///
/// # Safety
/// `src` and `dst` must hold k · n floats; `scr` 2n.
unsafe fn regret_match_raw(src: *const f32, dst: *mut f32, k: usize, n: usize, scr: *mut f32) {
    let (inv, uz) = (scr, scr.add(n));
    lanes!(n, |i| { F4::zero().st(inv.add(i)); }, |j| { *inv.add(j) = 0.0; });
    for a in 0..k {
        let r = src.add(a * n);
        lanes!(n, |i| { F4::ld(inv.add(i)).add(F4::ld(r.add(i)).max0()).st(inv.add(i)); }, |j| {
            *inv.add(j) += (*r.add(j)).max(0.0);
        });
    }
    // inv ← 1/Σ⁺ where Σ⁺ > 0, else 0; uz ← 1/k where Σ⁺ = 0, else 0
    let u = 1.0 / k as f32;
    let (one, uu, zero) = (F4::splat(1.0), F4::splat(u), F4::zero());
    lanes!(n, |i| {
        let t = F4::ld(inv.add(i));
        t.pos_select(one.div(t), zero).st(inv.add(i));
        t.pos_select(zero, uu).st(uz.add(i));
    }, |j| {
        let t = *inv.add(j);
        *inv.add(j) = if t > 0.0 { 1.0 / t } else { 0.0 };
        *uz.add(j) = if t > 0.0 { 0.0 } else { u };
    });
    for a in 0..k {
        let (r, d) = (src.add(a * n), dst.add(a * n));
        lanes!(n, |i| {
            F4::ld(r.add(i)).max0().mul(F4::ld(inv.add(i))).add(F4::ld(uz.add(i))).st(d.add(i));
        }, |j| {
            *d.add(j) = (*r.add(j)).max(0.0) * *inv.add(j) + *uz.add(j);
        });
    }
}

/// Regret matching in place (see `regret_match_from`)
pub fn regret_match(st: &mut [f32], k: usize, n: usize, scr: &mut [f32]) {
    assert!(st.len() >= k * n && scr.len() >= 2 * n);
    let p = st.as_mut_ptr();
    unsafe { regret_match_raw(p, p, k, n, scr.as_mut_ptr()) }
}

/// Regret matching from regrets `r` into `st` (k rows of n each); `scr` (2n) is scratch.
pub fn regret_match_from(r: &[f32], st: &mut [f32], k: usize, n: usize, scr: &mut [f32]) {
    assert!(r.len() >= k * n && st.len() >= k * n && scr.len() >= 2 * n);
    unsafe { regret_match_raw(r.as_ptr(), st.as_mut_ptr(), k, n, scr.as_mut_ptr()) }
}

/// Most actions a decision node may have
pub const MAX_K: usize = 32;

/// DCFR update of one decision node held as `f32`, fused with its value and regret matching. For every hand: the
/// node's value under the strategy played, out = Σ c_a · v_a; the strategy sums take that strategy,
/// s = s · ds + reach ⊙ c; the regrets take the action values, r = (r > 0 ? r · dp : r · dn) + v − out; and `c`
/// becomes the next strategy (regret matching on the new regrets, uniform where none is positive).
/// `r`, `s`, `c`, `v`: one row per action, each as long as `out` (a range of hands).
#[allow(clippy::too_many_arguments)]
pub fn update_fused(r: &mut [&mut [f32]], s: &mut [&mut [f32]], c: &mut [&mut [f32]], v: &[&[f32]], out: &mut [f32], reach: &[f32], dp: f32, dn: f32, ds: f32) {
    let n = out.len();
    let (vp, k) = (row_ptrs(v, n), v.len());
    assert!(r.len() == k && s.len() == k && c.len() == k && reach.len() >= n);
    let (rp, sp, cp) = (row_ptrs_mut(r, n), row_ptrs_mut(s, n), row_ptrs_mut(c, n));
    let (op, qp) = (out.as_mut_ptr(), reach.as_ptr());
    let (fp, fneg, fs) = (F4::splat(dp), F4::splat(dn), F4::splat(ds));
    let u = 1.0 / k as f32;
    let (one, uu, zero) = (F4::splat(1.0), F4::splat(u), F4::zero());
    unsafe {
        lanes!(n, |i| {
            let mut o = F4::ld(cp[0].add(i)).mul(F4::ld(vp[0].add(i)));
            for a in 1..k {
                o = o.add(F4::ld(cp[a].add(i)).mul(F4::ld(vp[a].add(i))));
            }
            o.st(op.add(i));
            let q = F4::ld(qp.add(i));
            let mut sum = F4::zero();
            for a in 0..k {
                let (ra, sa, ca) = (rp[a].add(i), sp[a].add(i), cp[a].add(i));
                let x = F4::ld(ra);
                // one of the two products is ±0: (x > 0 ? x · dp : x · dn) without a compare
                let nr = x.max0().mul(fp).add(x.min0().mul(fneg)).add(F4::ld(vp[a].add(i))).sub(o);
                nr.st(ra);
                F4::ld(sa).mul(fs).add(q.mul(F4::ld(ca))).st(sa);
                let pos = nr.max0();
                pos.st(ca);
                sum = sum.add(pos);
            }
            let inv = sum.pos_select(one.div(sum), zero);
            let uz = sum.pos_select(zero, uu);
            for &ca in cp.iter().take(k) {
                F4::ld(ca.add(i)).mul(inv).add(uz).st(ca.add(i));
            }
        }, |i| {
            let mut o = *cp[0].add(i) * *vp[0].add(i);
            for a in 1..k {
                o += *cp[a].add(i) * *vp[a].add(i);
            }
            *op.add(i) = o;
            let q = *qp.add(i);
            let mut sum = 0.0f32;
            for a in 0..k {
                let (ra, sa, ca) = (rp[a].add(i), sp[a].add(i), cp[a].add(i));
                let x = *ra;
                let nr = (if x > 0.0 { x * dp } else { x * dn }) + *vp[a].add(i) - o;
                *ra = nr;
                *sa = *sa * ds + q * *ca;
                let pos = nr.max(0.0);
                *ca = pos;
                sum += pos;
            }
            let (inv, uz) = if sum > 0.0 { (1.0 / sum, 0.0) } else { (0.0, u) };
            for &ca in cp.iter().take(k) {
                *ca.add(i) = *ca.add(i) * inv + uz;
            }
        });
    }
}

/// Row pointers of up to MAX_K rows, each checked to hold at least `n` floats
fn row_ptrs(rows: &[&[f32]], n: usize) -> [*const f32; MAX_K] {
    assert!((1..=MAX_K).contains(&rows.len()) && rows.iter().all(|x| x.len() >= n));
    let mut p = [core::ptr::null::<f32>(); MAX_K];
    for (a, x) in rows.iter().enumerate() {
        p[a] = x.as_ptr();
    }
    p
}

/// Mutable row pointers of up to MAX_K rows, each checked to hold at least `n` floats
fn row_ptrs_mut(rows: &mut [&mut [f32]], n: usize) -> [*mut f32; MAX_K] {
    assert!(rows.len() <= MAX_K && rows.iter().all(|x| x.len() >= n));
    let mut p = [core::ptr::null_mut::<f32>(); MAX_K];
    for (a, x) in rows.iter_mut().enumerate() {
        p[a] = x.as_mut_ptr();
    }
    p
}

/// `k` rows of `n` from `buf` (row a at a · n), each cut to the hands `h0..h1`
pub fn rows_of(buf: &[f32], k: usize, n: usize, h0: usize, h1: usize) -> [&[f32]; MAX_K] {
    let mut rows: [&[f32]; MAX_K] = [&[]; MAX_K];
    for (a, row) in rows.iter_mut().enumerate().take(k) {
        *row = &buf[a * n + h0..a * n + h1];
    }
    rows
}

/// The same, mutable
pub fn rows_of_mut(buf: &mut [f32], k: usize, n: usize) -> [&mut [f32]; MAX_K] {
    let mut rows: [&mut [f32]; MAX_K] = Default::default();
    for (row, chunk) in rows.iter_mut().zip(buf.chunks_mut(n).take(k)) {
        *row = chunk;
    }
    rows
}

/// The average strategy from strategy sums: out[a] = s[a] / Σ s (sums added in action order), or the current strategy
/// c[a] for a hand whose sums are all zero (as `Store::average`).
pub fn average_rows(out: &mut [&mut [f32]], s: &[&[f32]], c: &[&[f32]]) {
    let k = s.len();
    let n = out.first().map_or(0, |o| o.len());
    assert!(out.len() == k && c.len() == k);
    let (op, sp, cp) = (row_ptrs_mut(out, n), row_ptrs(s, n), row_ptrs(c, n));
    unsafe {
        lanes!(n, |i| {
            let mut t = F4::zero();
            for &sa in sp.iter().take(k) {
                t = t.add(F4::ld(sa.add(i)));
            }
            for a in 0..k {
                t.pos_select(F4::ld(sp[a].add(i)).div(t), F4::ld(cp[a].add(i))).st(op[a].add(i));
            }
        }, |i| {
            let mut t = 0.0f32;
            for &sa in sp.iter().take(k) {
                t += *sa.add(i);
            }
            for a in 0..k {
                *op[a].add(i) = if t > 0.0 { *sp[a].add(i) / t } else { *cp[a].add(i) };
            }
        });
    }
}

/// out = rows[0] + rows[1] + … (in that order)
pub fn sum_rows(out: &mut [f32], rows: &[&[f32]]) {
    let n = out.len();
    let (vp, k, op) = (row_ptrs(rows, n), rows.len(), out.as_mut_ptr());
    unsafe {
        lanes!(n, |i| {
            let mut o = F4::ld(vp[0].add(i));
            for &va in vp.iter().take(k).skip(1) {
                o = o.add(F4::ld(va.add(i)));
            }
            o.st(op.add(i));
        }, |i| {
            let mut o = *vp[0].add(i);
            for &va in vp.iter().take(k).skip(1) {
                o += *va.add(i);
            }
            *op.add(i) = o;
        });
    }
}

/// out = max(rows[0], rows[1], …)
pub fn max_rows(out: &mut [f32], rows: &[&[f32]]) {
    let n = out.len();
    let (vp, k, op) = (row_ptrs(rows, n), rows.len(), out.as_mut_ptr());
    unsafe {
        lanes!(n, |i| {
            let mut o = F4::ld(vp[0].add(i));
            for &va in vp.iter().take(k).skip(1) {
                o = o.max(F4::ld(va.add(i)));
            }
            o.st(op.add(i));
        }, |i| {
            let mut o = *vp[0].add(i);
            for &va in vp.iter().take(k).skip(1) {
                let x = *va.add(i);
                o = if x > o { x } else { o };
            }
            *op.add(i) = o;
        });
    }
}

/// out = Σ_a st[a] ⊙ rows[a] (a strategy's rows against the actions' values, summed in action order)
pub fn weighted_sum(out: &mut [f32], st: &[&[f32]], rows: &[&[f32]]) {
    let n = out.len();
    let (vp, k, op) = (row_ptrs(rows, n), rows.len(), out.as_mut_ptr());
    assert!(st.len() == k);
    let sp = row_ptrs(st, n);
    unsafe {
        lanes!(n, |i| {
            let mut o = F4::ld(sp[0].add(i)).mul(F4::ld(vp[0].add(i)));
            for a in 1..k {
                o = o.add(F4::ld(sp[a].add(i)).mul(F4::ld(vp[a].add(i))));
            }
            o.st(op.add(i));
        }, |i| {
            let mut o = *sp[0].add(i) * *vp[0].add(i);
            for a in 1..k {
                o += *sp[a].add(i) * *vp[a].add(i);
            }
            *op.add(i) = o;
        });
    }
}

/// DCFR regret update of one action's row: r = (r > 0 ? r · dp : r · dn) + v − out
pub fn update_regret(r: &mut [f32], v: &[f32], out: &[f32], dp: f32, dn: f32) {
    let n = r.len();
    assert!(v.len() >= n && out.len() >= n);
    let (sp, sn) = (F4::splat(dp), F4::splat(dn));
    let (rp, vp, op) = (r.as_mut_ptr(), v.as_ptr(), out.as_ptr());
    unsafe {
        lanes!(n, |i| {
            // one of the two products is ±0: (x > 0 ? x · dp : x · dn) without a compare
            let x = F4::ld(rp.add(i));
            x.max0().mul(sp).add(x.min0().mul(sn)).add(F4::ld(vp.add(i))).sub(F4::ld(op.add(i))).st(rp.add(i));
        }, |j| {
            let x = *rp.add(j);
            *rp.add(j) = (if x > 0.0 { x * dp } else { x * dn }) + *vp.add(j) - *op.add(j);
        });
    }
}

/// Strategy-sum update of one action's row: s = s · ds + reach ⊙ strategy
pub fn update_sum(s: &mut [f32], reach: &[f32], st: &[f32], ds: f32) {
    let n = s.len();
    assert!(reach.len() >= n && st.len() >= n);
    let sd = F4::splat(ds);
    let (sp, rp, tp) = (s.as_mut_ptr(), reach.as_ptr(), st.as_ptr());
    unsafe {
        lanes!(n, |i| {
            F4::ld(sp.add(i)).mul(sd).add(F4::ld(rp.add(i)).mul(F4::ld(tp.add(i)))).st(sp.add(i));
        }, |j| {
            *sp.add(j) = *sp.add(j) * ds + *rp.add(j) * *tp.add(j);
        });
    }
}

/// The largest |x|
pub fn max_abs(x: &[f32]) -> f32 {
    let n = x.len();
    let p = x.as_ptr();
    let mut m = F4::zero();
    let mut ms = 0.0f32;
    unsafe {
        lanes!(n, |i| { m = m.max(F4::ld(p.add(i)).abs()); }, |j| { ms = ms.max((*p.add(j)).abs()); });
    }
    m.hmax().max(ms)
}

/// dst = q · scale (i16 → f32); `dst.len()` values
pub fn decode_i16(dst: &mut [f32], q: &[i16], scale: f32) {
    let n = dst.len();
    assert!(q.len() >= n);
    let s = F4::splat(scale);
    let (d, qp) = (dst.as_mut_ptr(), q.as_ptr());
    unsafe {
        let mut i = 0;
        while i + 8 <= n {
            let (lo, hi) = F4::ld_i16x8(qp.add(i), s);
            lo.st(d.add(i));
            hi.st(d.add(i + 4));
            i += 8;
        }
        while i < n {
            *d.add(i) = *qp.add(i) as f32 * scale;
            i += 1;
        }
    }
}

/// dst = q · scale (u16 → f32)
pub fn decode_u16(dst: &mut [f32], q: &[u16], scale: f32) {
    let n = dst.len();
    assert!(q.len() >= n);
    let s = F4::splat(scale);
    let (d, qp) = (dst.as_mut_ptr(), q.as_ptr());
    unsafe {
        let mut i = 0;
        while i + 8 <= n {
            let (lo, hi) = F4::ld_u16x8(qp.add(i), s);
            lo.st(d.add(i));
            hi.st(d.add(i + 4));
            i += 8;
        }
        while i < n {
            *d.add(i) = *qp.add(i) as f32 * scale;
            i += 1;
        }
    }
}

/// q = round(x / scale) with scale = max|x| / 32767 (returned; 0 when x is all zero)
pub fn encode_i16(q: &mut [i16], x: &[f32]) -> f32 {
    let n = q.len();
    assert!(x.len() >= n);
    let m = max_abs(&x[..n]);
    // (NaN as well as 0: nothing to scale)
    if m.is_nan() || m <= 0.0 {
        q.fill(0);
        return 0.0;
    }
    let scale = ((m as f64) / 32767.0) as f32;
    let inv = (32767.0 / (m as f64)) as f32;
    let iv = F4::splat(inv);
    let (qp, xp) = (q.as_mut_ptr(), x.as_ptr());
    unsafe {
        let mut i = 0;
        while i + 8 <= n {
            F4::st_i16x8(qp.add(i), F4::ld(xp.add(i)), F4::ld(xp.add(i + 4)), iv);
            i += 8;
        }
        while i < n {
            *qp.add(i) = (*xp.add(i) * inv).round_ties_even().clamp(-32768.0, 32767.0) as i16;
            i += 1;
        }
    }
    scale
}

/// q = round(x / scale) with scale = max x / 65535 (x ≥ 0)
pub fn encode_u16(q: &mut [u16], x: &[f32]) -> f32 {
    let n = q.len();
    assert!(x.len() >= n);
    let m = max_abs(&x[..n]);
    // (NaN as well as 0: nothing to scale)
    if m.is_nan() || m <= 0.0 {
        q.fill(0);
        return 0.0;
    }
    let scale = ((m as f64) / 65535.0) as f32;
    let inv = (65535.0 / (m as f64)) as f32;
    let iv = F4::splat(inv);
    let (qp, xp) = (q.as_mut_ptr(), x.as_ptr());
    unsafe {
        let mut i = 0;
        while i + 8 <= n {
            F4::st_u16x8(qp.add(i), F4::ld(xp.add(i)), F4::ld(xp.add(i + 4)), iv);
            i += 8;
        }
        while i < n {
            *qp.add(i) = (*xp.add(i) * inv).round_ties_even().clamp(0.0, 65535.0) as u16;
            i += 1;
        }
    }
    scale
}

/* ---------- terminal masses ---------- */

/// Scratch for `masses`: four interleaved lanes per hand position.
pub struct KernBuf {
    ir: Vec<f32>,
    w4: Vec<f32>,
    t4: Vec<f32>,
    a4: Vec<f32>,
}

impl KernBuf {
    pub fn new(n: usize) -> KernBuf {
        let m = 4 * (n + 4);
        KernBuf { ir: vec![0.0; m], w4: vec![0.0; m], t4: vec![0.0; m], a4: vec![0.0; m] }
    }
    pub fn bytes(&self) -> usize {
        4 * (self.ir.len() + self.w4.len() + self.t4.len() + self.a4.len())
    }
}

/// For up to four opponent reach vectors (hand index space), the opponent mass each hand faces on this deal, with
/// card removal by inclusion–exclusion over cards: `all` (every compatible hand) and, with `showdown`, `weak`
/// (compatible hands with a lower score) and `tie` (compatible hands with the same score). The four reach vectors run
/// in the four SIMD lanes. Hands holding the dealt card get 0. Outputs are `n` floats per lane (unused lanes are
/// left alone).
#[allow(clippy::too_many_arguments)]
pub fn masses(
    deal: &Deal,
    n: usize,
    reach: &[&[f32]],
    showdown: bool,
    buf: &mut KernBuf,
    all: &mut [&mut [f32]],
    weak: &mut [&mut [f32]],
    tie: &mut [&mut [f32]],
) {
    let lanes = reach.len();
    assert!((1..=4).contains(&lanes) && all.len() >= lanes);
    if showdown {
        assert!(weak.len() >= lanes && tie.len() >= lanes);
    }
    let m = deal.ord.len();
    let ir = buf.ir.as_mut_ptr();
    // ---- interleave: ir[4t + l] = reach_l[ord[t]] ----
    unsafe {
        let zero: [f32; 4] = [0.0; 4];
        let src: [*const f32; 4] = [0, 1, 2, 3].map(|l| if l < lanes { reach[l].as_ptr() } else { zero.as_ptr() });
        let step: [usize; 4] = [0, 1, 2, 3].map(|l| if l < lanes { 1 } else { 0 });
        if deal.identity && lanes == 4 {
            let mut t = 0;
            while t + 4 <= m {
                let r = F4::transpose(F4::ld(src[0].add(t)), F4::ld(src[1].add(t)), F4::ld(src[2].add(t)), F4::ld(src[3].add(t)));
                for (j, v) in r.iter().enumerate() {
                    v.st(ir.add(4 * (t + j)));
                }
                t += 4;
            }
            while t < m {
                for l in 0..4 {
                    *ir.add(4 * t + l) = *src[l].add(t);
                }
                t += 1;
            }
        } else {
            for t in 0..m {
                let i = deal.ord[t] as usize;
                for l in 0..4 {
                    *ir.add(4 * t + l) = *src[l].add(i * step[l]);
                }
            }
        }
    }
    // ---- passes in ascending score ----
    let mut pf = [F4::zero(); 52];
    let mut run = F4::zero();
    let (ca, cb) = (&deal.ca, &deal.cb);
    let (w4, t4, a4) = (buf.w4.as_mut_ptr(), buf.t4.as_mut_ptr(), buf.a4.as_mut_ptr());
    unsafe {
        if showdown {
            for &(g0, g1) in &deal.groups {
                let (g0, g1) = (g0 as usize, g1 as usize);
                if g1 == g0 + 1 {
                    // a hand alone in its group ties with nothing
                    let t = g0;
                    let (a, b) = (*ca.get_unchecked(t) as usize, *cb.get_unchecked(t) as usize);
                    let x = F4::ld(ir.add(4 * t));
                    run.sub(pf[a]).sub(pf[b]).st(w4.add(4 * t));
                    F4::zero().st(t4.add(4 * t));
                    run = run.add(x);
                    pf[a] = pf[a].add(x);
                    pf[b] = pf[b].add(x);
                    continue;
                }
                for t in g0..g1 {
                    let (a, b) = (*ca.get_unchecked(t) as usize, *cb.get_unchecked(t) as usize);
                    run.sub(pf[a]).sub(pf[b]).st(w4.add(4 * t));
                }
                for t in g0..g1 {
                    let (a, b) = (*ca.get_unchecked(t) as usize, *cb.get_unchecked(t) as usize);
                    let x = F4::ld(ir.add(4 * t));
                    run = run.add(x);
                    pf[a] = pf[a].add(x);
                    pf[b] = pf[b].add(x);
                }
                // compatible mass at or below the group, minus the weaker part, plus the hand itself (counted out twice)
                for t in g0..g1 {
                    let (a, b) = (*ca.get_unchecked(t) as usize, *cb.get_unchecked(t) as usize);
                    run.sub(pf[a]).sub(pf[b]).sub(F4::ld(w4.add(4 * t))).add(F4::ld(ir.add(4 * t))).st(t4.add(4 * t));
                }
            }
        } else {
            for t in 0..m {
                let (a, b) = (*ca.get_unchecked(t) as usize, *cb.get_unchecked(t) as usize);
                let x = F4::ld(ir.add(4 * t));
                run = run.add(x);
                pf[a] = pf[a].add(x);
                pf[b] = pf[b].add(x);
            }
        }
        for t in 0..m {
            let (a, b) = (*ca.get_unchecked(t) as usize, *cb.get_unchecked(t) as usize);
            run.sub(pf[a]).sub(pf[b]).add(F4::ld(ir.add(4 * t))).st(a4.add(4 * t));
        }
    }
    // ---- back to hand index space ----
    scatter(deal, n, lanes, a4, all);
    if showdown {
        scatter(deal, n, lanes, w4, weak);
        scatter(deal, n, lanes, t4, tie);
    }
}

/// dst[l][ord[t]] = src[4t + l] for the first `lanes` lanes, and 0 for the hands holding the dealt card
fn scatter(deal: &Deal, n: usize, lanes: usize, src: *const f32, dst: &mut [&mut [f32]]) {
    let m = deal.ord.len();
    for out in dst.iter().take(lanes) {
        assert!(out.len() >= n);
    }
    unsafe {
        if deal.identity && lanes == 4 {
            let d: [*mut f32; 4] = [0, 1, 2, 3].map(|l| dst[l].as_mut_ptr());
            let mut t = 0;
            while t + 4 <= m {
                let r = F4::transpose(F4::ld(src.add(4 * t)), F4::ld(src.add(4 * t + 4)), F4::ld(src.add(4 * t + 8)), F4::ld(src.add(4 * t + 12)));
                for l in 0..4 {
                    r[l].st(d[l].add(t));
                }
                t += 4;
            }
            while t < m {
                for l in 0..4 {
                    *d[l].add(t) = *src.add(4 * t + l);
                }
                t += 1;
            }
        } else {
            for (l, out) in dst.iter_mut().enumerate().take(lanes) {
                let d = out.as_mut_ptr();
                for t in 0..m {
                    *d.add(deal.ord[t] as usize) = *src.add(4 * t + l);
                }
                for &i in &deal.blocked {
                    *d.add(i as usize) = 0.0;
                }
            }
        }
    }
}
