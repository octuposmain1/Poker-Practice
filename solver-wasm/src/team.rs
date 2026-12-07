//! A team of threads stepping through the phases of the solver's passes together. Within a phase the threads claim
//! work items (ranges of hands, terminal batches, river subtrees) from a shared counter; a spinning barrier ends the
//! phase, and the last thread to reach it runs the phase's serial step (if any) and resets the counter before
//! releasing the others. Spinning keeps a phase change to well under a microsecond natively, where waking sleeping
//! threads (rayon's join, and `Atomics.wait` in browsers) costs tens of microseconds — more than a sweep on a river.
//!
//! Which thread runs which item changes nothing in the results: every item writes its own memory, and every reduction
//! runs in a serial step in a fixed order.
//!
//! Without the `threads` feature a team has one member and the same code runs sequentially.

use std::sync::atomic::{AtomicUsize, Ordering};

/// Spins before a waiting member starts yielding (natively)
const SPINS: u32 = 1 << 14;

pub struct Team {
    size: usize,
    next: AtomicUsize,
    arrived: AtomicUsize,
    generation: AtomicUsize,
}

impl Team {
    pub fn new(size: usize) -> Team {
        assert!(size >= 1);
        Team { size, next: AtomicUsize::new(0), arrived: AtomicUsize::new(0), generation: AtomicUsize::new(0) }
    }

    pub fn size(&self) -> usize {
        self.size
    }

    /// The next unclaimed work item of the current phase, if one below `total` is left.
    #[inline]
    pub fn claim(&self, total: usize) -> Option<usize> {
        let i = self.next.fetch_add(1, Ordering::Relaxed);
        (i < total).then_some(i)
    }

    /// Ends the phase for this thread: waits for the whole team; the last thread to arrive runs `serial` first.
    /// Everything written before the barrier is visible to every thread after it.
    pub fn barrier(&self, serial: impl FnOnce()) {
        let gen = self.generation.load(Ordering::Acquire);
        if self.arrived.fetch_add(1, Ordering::AcqRel) + 1 == self.size {
            serial();
            self.next.store(0, Ordering::Relaxed);
            self.arrived.store(0, Ordering::Relaxed);
            self.generation.store(gen.wrapping_add(1), Ordering::Release);
        } else {
            let mut spins = 0u32;
            while self.generation.load(Ordering::Acquire) == gen {
                if spins < SPINS {
                    spins += 1;
                    std::hint::spin_loop();
                } else {
                    // natively, give the core back if this member has waited long (another member was descheduled);
                    // a wasm thread cannot yield, and keeps spinning
                    #[cfg(not(target_arch = "wasm32"))]
                    std::thread::yield_now();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_member_runs_everything_in_order() {
        let t = Team::new(1);
        let mut got = Vec::new();
        while let Some(i) = t.claim(3) {
            got.push(i);
        }
        let mut serial = false;
        t.barrier(|| serial = true);
        assert!(serial);
        assert_eq!(got, vec![0, 1, 2]);
        // the counter starts again after the barrier
        assert_eq!(t.claim(1), Some(0));
    }

    #[test]
    fn threads_claim_each_item_once_per_phase() {
        let t = Team::new(4);
        let hits: Vec<AtomicUsize> = (0..3 * 100).map(|_| AtomicUsize::new(0)).collect();
        let serial = AtomicUsize::new(0);
        std::thread::scope(|s| {
            for _ in 0..4 {
                s.spawn(|| {
                    for phase in 0..3 {
                        while let Some(i) = t.claim(100) {
                            hits[phase * 100 + i].fetch_add(1, Ordering::Relaxed);
                        }
                        t.barrier(|| {
                            serial.fetch_add(1, Ordering::Relaxed);
                        });
                    }
                });
            }
        });
        assert!(hits.iter().all(|h| h.load(Ordering::Relaxed) == 1));
        assert_eq!(serial.load(Ordering::Relaxed), 3);
    }
}
