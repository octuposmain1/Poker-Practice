/* Heads-up flop and turn decisions solved one street deep: DCFR over the current street's betting, with the streets
   after it estimated by a leaf evaluator (depth-limited solving). It runs riverSolve (river_cfr.js) unchanged, with its
   tree (check, 33%, 75%, 150%, all-in; raises 2.5x and all-in, at most 3), its DCFR schedule and stopping rules, through
   the terminal hook. Works in browsers, in the engine worker and in Node.

   Entries. Each player's range is grouped into buckets: a polarity class from the board (strong value, high-equity
   draws, bluff-catchers, weak air), then equal-weight strength bands inside each class (about 28 buckets a player).
   The hero's own combo rides along as one more entry of negligible weight (a probe): it gets its own strategy and
   values from its exact equities and card removal, without moving the equilibrium.

   Leaf interface (pluggable; cfvn_leaf.js describes a neural leaf with the same signature):
     leaf.evalLeaf(oopReach, ipReach, pot, effBehind, board, outOOP, outIP)
       oopReach, ipReach  Float64Array(N): reach of each solver entry (0 for the other player's entries)
       pot                chips in the pot at the leaf; effBehind: the effective stack still behind
       board              the board cards now
       outOOP, outIP      Float64Array(N) or null: each entry's counterfactual pot share in chips,
                          Σ_opponent reach × compatible fraction × realized share × pot.
                          The solver asks for one player at a time, so one of them is null.
   The solver turns pot shares into payoffs (chip EV, or ICM through the river solver's payoff function).

   Default leaf. Equity of each bucket (and of the probe) against each opponent bucket, over every river card on the
   turn, or over a stratified sample of turn+river pairs on the flop (every card equally often), with exact card
   removal. Realization is polarity-aware instead of one flat curve: each entry's class against this opponent range
   (strong value, high-equity draw, bluff-catcher, weak air) and position give a factor ρ, scaled by the street (two
   streets left on the flop, one on the turn) and by the stack-to-pot ratio behind (an all-in leaf is pure equity).
   A pair's pot share is eq·ρa / (eq·ρa + (1 − eq)·ρb): equal factors give plain equity, and the two shares always sum
   to 1, so the game stays constant-sum in chips.

   PT.streetSpec(G, h, asm, sizes, reroot, withAct, opt) → solver input, or null when the spot is not a heads-up flop or turn
   PT.streetDecision(G, h, asm, sizes, opt)        → { spec, sol, node, v, rerooted, share, toBB, lockSol, lv, ms, pre }
                                                      opt: { budget, lockType, leaf }; leaf as streetSpec takes it
   PT.STREET_BUDGET                                 the default limits: setup and solving together in maxMs
   PT.streetLeaf(pre)                                the default leaf for a precomputed spot
   PT.streetCache                                    the precompute cache (the last 8 spots): clear, size, keys, delete
   PT.STREET_RHO                                     the realization factors */
(function (G0) {
'use strict';
const PT = G0.PT || (G0.PT = {});
const BB = 100;
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
/* maxMs: setup and both solves; lockMs: kept for the style-locked solve, which converges in a few dozen iterations;
   minIter / lockMinIter: floors, so a slow (cold) start still grades from a usable strategy */
const STREET_BUDGET = { maxMs: 100, maxIter: 1500, target: 0.003, lockMs: 15, minIter: 50, lockMinIter: 25 };
/* buckets per class: [air, draw, catcher, value] */
const NB = [6, 6, 9, 7], CLASS = ['air', 'draw', 'catcher', 'value'];
/* realization factor before scaling, by category and position [OOP, IP] */
const STREET_RHO = { value: [1.06, 1.12], draw: [0.86, 0.98], catcher: [0.84, 0.96], air: [0.62, 0.80] };
const LAMBDA = [0, 1, 0.6, 0]; // by street: flop leaves have two streets left, turn leaves one
const CAT_ID = { air: 0, draw: 1, catcher: 2, value: 3 }, CAT_NAME = ['air', 'draw', 'catcher', 'value'];
const FLOP_WORK = 100000; // seven-card evaluations for the flop sample (about 22 ms; t_street checks it against full enumeration)

/* ---------- buckets ---------- */
function classOf(bi, k, st) {
  const hs = bi.hs[k], pot = bi.pot[k];
  if (hs >= 0.85) return 3;
  if (pot >= (st === 1 ? 0.25 : 0.15)) return 1;
  if (hs >= 0.4) return 2;
  return 0;
}
function bucketize(bi, w, st, extra) {
  let mx = 0; for (const k of bi.live) if (w[k] > mx) mx = w[k];
  const bk = new Int16Array(PT.NC).fill(-1), list = [], byCls = [[], [], [], []];
  if (!(mx > 0)) return null;
  for (const k of bi.live) if (w[k] > mx * 1e-3) { list.push(k); byCls[classOf(bi, k, st)].push(k); }
  const W = [], cls = [];
  for (let c = 0; c < 4; c++) {
    const L = byCls[c]; if (!L.length) continue;
    L.sort((x, y) => bi.ehs[x] - bi.ehs[y]);
    let tot = 0; for (const k of L) tot += w[k];
    const n = Math.min(NB[c], L.length), base = W.length;
    for (let b = 0; b < n; b++) { W.push(0); cls.push(c); }
    let run = 0;
    for (const k of L) { const b = Math.min(n - 1, Math.floor(n * (run + w[k] / 2) / tot)); bk[k] = base + b; W[base + b] += w[k]; run += w[k]; }
  }
  // drop empty bands (renumber)
  const map = new Int16Array(W.length).fill(-1), W2 = [], cls2 = [];
  W.forEach((x, b) => { if (x > 0) { map[b] = W2.length; W2.push(x); cls2.push(cls[b]); } });
  for (const k of list) bk[k] = map[bk[k]];
  return { bk, list, W: Float64Array.from(W2), cls: Uint8Array.from(cls2), n: W2.length, w };
}

/* ---------- precompute: bucket-vs-bucket equities and compatible fractions ---------- */
function rng32(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function runoutsFor(board, st, nU) {
  const dead = new Uint8Array(52); for (const c of board) dead[c] = 1;
  const deck = []; for (let c = 0; c < 52; c++) if (!dead[c]) deck.push(c);
  if (st === 2) return { list: deck.map(c => [c]), exact: true };
  /* Flop: offsets d pair each card of a shuffled ring with the one d places on; offsets 1..24 cover all pairs once and
     each offset uses every card exactly twice. Seeded from the board, so the same spot always gives the same sample
     (and the game's random stream is untouched). */
  const m = deck.length, half = (m - 1) >> 1;
  const D = Math.max(2, Math.min(6, half, Math.floor(FLOP_WORK / (m * Math.max(1, nU)))));
  let seed = 0x9E3779B9; for (const c of board) seed = Math.imul(seed ^ (c + 1), 0x85EBCA6B) >>> 0;
  const R = rng32(seed), ring = deck.slice();
  for (let i = m - 1; i > 0; i--) { const j = Math.floor(R() * (i + 1)); const t = ring[i]; ring[i] = ring[j]; ring[j] = t; }
  const offs = []; for (let d = 1; d <= half; d++) offs.push(d);
  for (let i = offs.length - 1; i > 0; i--) { const j = Math.floor(R() * (i + 1)); const t = offs[i]; offs[i] = offs[j]; offs[j] = t; }
  const list = []; for (let q = 0; q < D; q++) { const d = offs[q]; for (let i = 0; i < m; i++) list.push([ring[i], ring[(i + d) % m]]); }
  return { list, exact: false, offsets: D };
}
/* O: OOP buckets, I: IP buckets (bucketize results); heroK: the hero's combo; hp: the hero's side (0 OOP, 1 IP) */
function precompute(board, st, O, I, heroK, hp) {
  const t0 = now(), CA = PT.CA, CB = PT.CB, BO = O.n, BI = I.n;
  const wO = O.w, wI = I.w, bkO = O.bk, bkI = I.bk;
  // the union of both lists and the hero's combo
  const inU = new Uint8Array(PT.NC), U = [];
  for (const k of O.list) if (!inU[k]) { inU[k] = 1; U.push(k); }
  for (const k of I.list) if (!inU[k]) { inU[k] = 1; U.push(k); }
  if (heroK >= 0 && !inU[heroK]) { inU[heroK] = 1; U.push(heroK); }
  const nU = U.length;
  const ua = new Uint8Array(nU), ub = new Uint8Array(nU), uO = new Float64Array(nU), uI = new Float64Array(nU), ubO = new Int16Array(nU), ubI = new Int16Array(nU);
  let hU = -1;
  U.forEach((k, x) => {
    ua[x] = CA[k]; ub[x] = CB[k];
    uO[x] = bkO[k] >= 0 ? wO[k] : 0; uI[x] = bkI[k] >= 0 ? wI[k] : 0; ubO[x] = bkO[k]; ubI[x] = bkI[k];
    if (k === heroK) hU = x;
  });
  // the probe's opponent side: IP buckets for an OOP hero, OOP buckets for an IP hero
  const BH = hp === 0 ? BI : BO, hOppW = hp === 0 ? uI : uO, hOppB = hp === 0 ? ubI : ubO;
  /* compatible fractions, independent of the runout: F[a·BI + b] for OOP bucket a and IP bucket b; FH[b] for the probe */
  const CWI = new Float64Array(52 * BI), WIb = new Float64Array(BI), CWO = new Float64Array(52 * BO), WOb = new Float64Array(BO);
  for (let x = 0; x < nU; x++) {
    if (uI[x] > 0) { const b = ubI[x], v = uI[x]; WIb[b] += v; CWI[ua[x] * BI + b] += v; CWI[ub[x] * BI + b] += v; }
    if (uO[x] > 0) { const a = ubO[x], v = uO[x]; WOb[a] += v; CWO[ua[x] * BO + a] += v; CWO[ub[x] * BO + a] += v; }
  }
  const Fraw = new Float64Array(BO * BI);
  for (let x = 0; x < nU; x++) {
    const v = uO[x]; if (!(v > 0)) continue;
    const a = ubO[x], ra = ua[x] * BI, rb = ub[x] * BI, self = uI[x] > 0 ? ubI[x] : -1, o = a * BI;
    for (let b = 0; b < BI; b++) Fraw[o + b] += v * (WIb[b] - CWI[ra + b] - CWI[rb + b] + (self === b ? uI[x] : 0));
  }
  const F = new Float64Array(BO * BI);
  for (let a = 0; a < BO; a++) for (let b = 0; b < BI; b++) { const d = O.W[a] * I.W[b]; F[a * BI + b] = d > 0 ? Fraw[a * BI + b] / d : 0; }
  const FH = new Float64Array(BH);
  if (hU >= 0) {
    const CW = hp === 0 ? CWI : CWO, Wb = hp === 0 ? WIb : WOb, self = hOppW[hU] > 0 ? hOppB[hU] : -1;
    for (let b = 0; b < BH; b++) FH[b] = Wb[b] > 0 ? (Wb[b] - CW[ua[hU] * BH + b] - CW[ub[hU] * BH + b] + (self === b ? hOppW[hU] : 0)) / Wb[b] : 0;
  }
  /* equities over the runouts: NUM / DEN pair-weighted, OOP rows against IP buckets; the probe against its opponent */
  const R = runoutsFor(board, st, nU), full = board.slice();
  const NUM = new Float64Array(BO * BI), DEN = new Float64Array(BO * BI), NH = new Float64Array(BH), DH = new Float64Array(BH);
  const TI = new Float64Array(BI), CTI = new Float64Array(52 * BI), LI = new Float64Array(BI), CLI = new Float64Array(52 * BI);
  const TO = new Float64Array(BO), CTO = new Float64Array(52 * BO), LO = new Float64Array(BO), CLO = new Float64Array(52 * BO);
  const sc = new Int32Array(nU), alive = new Int32Array(nU), keys = new Float64Array(nU);
  let evals = 0;
  for (const ro of R.list) {
    full.length = board.length; for (const c of ro) full.push(c);
    const r0 = ro[0], r1 = ro.length > 1 ? ro[1] : -1;
    TI.fill(0); CTI.fill(0); LI.fill(0); CLI.fill(0); TO.fill(0); CTO.fill(0); LO.fill(0); CLO.fill(0);
    let n = 0;
    for (let x = 0; x < nU; x++) {
      const a = ua[x], b = ub[x];
      if (a === r0 || b === r0 || a === r1 || b === r1) continue;
      sc[x] = PT.eval2b(a, b, full); evals++;
      keys[n] = sc[x] * 4096 + x; alive[n++] = x;
      if (uI[x] > 0) { const q = ubI[x], v = uI[x]; TI[q] += v; CTI[a * BI + q] += v; CTI[b * BI + q] += v; }
      if (uO[x] > 0) { const q = ubO[x], v = uO[x]; TO[q] += v; CTO[a * BO + q] += v; CTO[b * BO + q] += v; }
    }
    const ks = keys.subarray(0, n); ks.sort();
    // ascending score; each tie group is added half before and half after it is read (ties count half)
    for (let i = 0; i < n;) {
      const s0 = Math.floor(ks[i] / 4096); let j = i; while (j < n && Math.floor(ks[j] / 4096) === s0) j++;
      for (let t = i; t < j; t++) {
        const x = ks[t] % 4096, a = ua[x], b = ub[x];
        if (uI[x] > 0) { const q = ubI[x], v = 0.5 * uI[x]; LI[q] += v; CLI[a * BI + q] += v; CLI[b * BI + q] += v; }
        if (uO[x] > 0) { const q = ubO[x], v = 0.5 * uO[x]; LO[q] += v; CLO[a * BO + q] += v; CLO[b * BO + q] += v; }
      }
      for (let t = i; t < j; t++) {
        const x = ks[t] % 4096, ra = ua[x] * BI, rb = ub[x] * BI;
        const v = uO[x];
        if (v > 0) {
          const o = ubO[x] * BI, self = uI[x] > 0 ? ubI[x] : -1, sw = uI[x];
          for (let q = 0; q < BI; q++) {
            const sf = self === q ? sw : 0;
            NUM[o + q] += v * (LI[q] - CLI[ra + q] - CLI[rb + q] + 0.5 * sf);
            DEN[o + q] += v * (TI[q] - CTI[ra + q] - CTI[rb + q] + sf);
          }
        }
        if (x === hU) {
          const L = hp === 0 ? LI : LO, CL = hp === 0 ? CLI : CLO, T = hp === 0 ? TI : TO, CT = hp === 0 ? CTI : CTO;
          const pa = ua[x] * BH, pb = ub[x] * BH, self = hOppW[x] > 0 ? hOppB[x] : -1, sw = hOppW[x];
          for (let q = 0; q < BH; q++) {
            const sf = self === q ? sw : 0;
            NH[q] += L[q] - CL[pa + q] - CL[pb + q] + 0.5 * sf;
            DH[q] += T[q] - CT[pa + q] - CT[pb + q] + sf;
          }
        }
      }
      for (let t = i; t < j; t++) {
        const x = ks[t] % 4096, a = ua[x], b = ub[x];
        if (uI[x] > 0) { const q = ubI[x], v = 0.5 * uI[x]; LI[q] += v; CLI[a * BI + q] += v; CLI[b * BI + q] += v; }
        if (uO[x] > 0) { const q = ubO[x], v = 0.5 * uO[x]; LO[q] += v; CLO[a * BO + q] += v; CLO[b * BO + q] += v; }
      }
      i = j;
    }
  }
  // equities: OOP bucket a vs IP bucket b; the IP view is 1 − that (the same pairs); the probe vs its opponent's buckets
  const EQ = new Float64Array(BO * BI), EH = new Float64Array(BH);
  for (let x = 0; x < BO * BI; x++) EQ[x] = DEN[x] > 0 ? NUM[x] / DEN[x] : 0.5;
  for (let q = 0; q < BH; q++) EH[q] = DH[q] > 0 ? NH[q] / DH[q] : 0.5;
  // each entry's equity against the whole opponent range, and its realization category
  const eqO = new Float64Array(BO), eqI = new Float64Array(BI);
  for (let a = 0; a < BO; a++) { let s = 0, d = 0; for (let b = 0; b < BI; b++) { s += NUM[a * BI + b]; d += DEN[a * BI + b]; } eqO[a] = d > 0 ? s / d : 0.5; }
  for (let b = 0; b < BI; b++) { let s = 0, d = 0; for (let a = 0; a < BO; a++) { s += DEN[a * BI + b] - NUM[a * BI + b]; d += DEN[a * BI + b]; } eqI[b] = d > 0 ? s / d : 0.5; }
  let sH = 0, dH = 0; for (let q = 0; q < BH; q++) { const m = (hp === 0 ? I.W : O.W)[q] * FH[q]; sH += m * EH[q]; dH += m; }
  const eqH = dH > 0 ? sH / dH : 0.5;
  const bi = PT.boardInfo(board);
  const catOf = (c, e) => c === 3 ? (e >= 0.6 ? 3 : 2) : c === 1 ? (e >= 0.6 ? 3 : 1) : e >= 0.7 ? 3 : e < 0.25 || (c === 0 && e < 0.3) ? 0 : 2;
  const catO = Uint8Array.from(O.cls, (c, a) => catOf(c, eqO[a])), catI = Uint8Array.from(I.cls, (c, b) => catOf(c, eqI[b]));
  const catH = heroK >= 0 ? catOf(classOf(bi, heroK, st), eqH) : 2;
  return { st, board: board.slice(), O, I, BO, BI, BH, F, FH, EQ, EH, eqO, eqI, eqH, catO, catI, catH, hp, heroK, hU,
    runouts: R.list.length, exact: R.exact, offsets: R.offsets || 0, evals, nU, ms: now() - t0 };
}
const PRE = new Map();
function hashW(w, live) { let h = 0x811c9dc5; for (const k of live) h = Math.imul(h ^ Math.round((w[k] || 0) * 1e6), 16777619); return h >>> 0; }
function precomputed(board, st, wO, wI, heroK, hp) {
  const bi = PT.boardInfo(board), key = [board.join(','), hashW(wO, bi.live), hashW(wI, bi.live), heroK, hp].join('|');
  let p = PRE.get(key);
  if (p) { PRE.delete(key); PRE.set(key, p); return p; }
  const O = bucketize(bi, wO, st), I = bucketize(bi, wI, st);
  if (!O || !I || O.n + I.n + 1 > 127) return null;
  p = precompute(board, st, O, I, heroK, hp);
  PRE.set(key, p); if (PRE.size > 8) PRE.delete(PRE.keys().next().value);
  return p;
}

/* ---------- the default leaf ---------- */
/* Entries: OOP buckets 0..BO-1, IP buckets BO..BO+BI-1, the probe last (on the hero's side). */
function streetLeaf(pre) {
  const BO = pre.BO, BI = pre.BI, BH = pre.BH, N = BO + BI + 1, hI = N - 1, hp = pre.hp, lam = LAMBDA[pre.st] || 0;
  const rhoAt = (cat, pos, g) => { const r0 = STREET_RHO[CAT_NAME[cat]][pos]; return 1 + (r0 - 1) * lam * g; };
  const cache = new Map();
  /* the matrices for one stack-to-pot ratio: SO[a·BI+b] = F·share of OOP, SI = F·(1 − share); SH[q] = FH·probe share */
  function at(spr) {
    const key = Math.round(spr * 1000);
    let m = cache.get(key); if (m) return m;
    const g = Math.min(1, spr / 4), rO = Float64Array.from(pre.catO, c => rhoAt(c, 0, g)), rI = Float64Array.from(pre.catI, c => rhoAt(c, 1, g));
    const SO = new Float64Array(BO * BI), SI = new Float64Array(BO * BI), SH = new Float64Array(BH);
    for (let a = 0; a < BO; a++) for (let b = 0; b < BI; b++) {
      const x = a * BI + b, e = pre.EQ[x], u = e * rO[a], v = (1 - e) * rI[b], s = u + v > 0 ? u / (u + v) : 0.5;
      SO[x] = pre.F[x] * s; SI[x] = pre.F[x] * (1 - s);
    }
    const rH = rhoAt(pre.catH, hp, g), rOpp = hp === 0 ? rI : rO;
    for (let q = 0; q < BH; q++) { const e = pre.EH[q], u = e * rH, v = (1 - e) * rOpp[q]; SH[q] = pre.FH[q] * (u + v > 0 ? u / (u + v) : 0.5); }
    m = { SO, SI, SH }; cache.set(key, m);
    return m;
  }
  function evalLeaf(oopReach, ipReach, pot, effBehind, board, outOOP, outIP) {
    const M = at(pot > 0 ? Math.max(0, effBehind) / pot : 0);
    if (outOOP) {
      const SO = M.SO;
      for (let a = 0; a < BO; a++) { let s = 0; const o = a * BI; for (let b = 0; b < BI; b++) s += SO[o + b] * ipReach[BO + b]; outOOP[a] = s * pot; }
      for (let i = BO; i < N; i++) outOOP[i] = 0;
      if (hp === 0) { let s = 0; for (let q = 0; q < BI; q++) s += M.SH[q] * ipReach[BO + q]; outOOP[hI] = s * pot; }
    }
    if (outIP) {
      const SI = M.SI;
      for (let i = 0; i < N; i++) outIP[i] = 0;
      for (let a = 0; a < BO; a++) { const r = oopReach[a]; if (!r) continue; const o = a * BI; for (let b = 0; b < BI; b++) outIP[BO + b] += SI[o + b] * r; }
      for (let b = 0; b < BI; b++) outIP[BO + b] *= pot;
      if (hp === 1) { let s = 0; for (let q = 0; q < BO; q++) s += M.SH[q] * oopReach[q]; outIP[hI] = s * pot; }
    }
  }
  return { evalLeaf, N, kind: 'js', describe: () => `polarity-aware realization over ${pre.exact ? 'every river card' : `${pre.runouts} stratified turn+river runouts`}` };
}

/* ---------- solver input ---------- */
function streetSpec(G, h, asm, sizes, reroot, withAct, opt) {
  const S = G.streetStart;
  if (!S || S.street !== G.street || (G.street !== 1 && G.street !== 2)) return null;
  const M = PT.cfrSpotMoney(G, h, S, reroot);
  if (!M) return null;
  const seats = M.seats, hp = M.hp;
  const rngOf = m => reroot ? seats.map(s => (m === 'act' && G.trk.act[s]) || G.trk.base[s]) : [(m === 'act' && S.act[0]) || S.base[0], (m === 'act' && S.act[1]) || S.base[1]];
  const rng = rngOf(asm), hh = G.players[h].hand, heroK = hh ? PT.CIDX[hh[0] * 52 + hh[1]] : -1;
  const pre = precomputed(G.board, G.street, rng[0], rng[1], heroK, hp);
  if (!pre || pre.hU < 0) return null;
  const BO = pre.BO, BI = pre.BI, N = BO + BI + 1, hI = N - 1;
  // opt.leaf: a leaf object, or a function of the precomputed spot that returns one (cfvn_leaf.js); else the default
  const leaf = (opt && opt.leaf && (typeof opt.leaf === 'function' ? opt.leaf(pre) : opt.leaf)) || streetLeaf(pre);
  // entries: unique fake cards (no two entries collide; card removal lives in F and FH), scores ascending = kept in order
  const a = new Uint8Array(N), b = new Uint8Array(N), score = new Int32Array(N);
  for (let i = 0; i < N; i++) { a[i] = i; b[i] = i + 128; score[i] = i; }
  const weights = (ro, ri) => {
    const w0 = new Float64Array(N), w1 = new Float64Array(N);
    for (let x = 0; x < BO; x++) w0[x] = ro[x]; for (let x = 0; x < BI; x++) w1[BO + x] = ri[x];
    const tot = hp === 0 ? ro.reduce((s, x) => s + x, 0) : ri.reduce((s, x) => s + x, 0);
    (hp === 0 ? w0 : w1)[hI] = tot * 1e-9; // the probe
    return [w0, w1];
  };
  const w = weights(pre.O.W, pre.I.W);
  // vs. Table: the same buckets weighted by the real-style ranges (within a bucket the mix of hands is kept)
  let wAct = null;
  if (withAct) {
    const ra = rngOf('act'), sum = (B, wr) => { const W = new Float64Array(B.n); for (const k of B.list) if (B.bk[k] >= 0) W[B.bk[k]] += wr[k] || 0; return W; };
    wAct = weights(sum(pre.O, ra[0]), sum(pre.I, ra[1]));
  }
  const F = pre.F, FH = pre.FH, P0 = M.P0, eff = M.eff, board = G.board.slice();
  /* opponent mass each entry faces (card removal through the compatible fractions) */
  function mass(i, r) {
    let s = 0;
    if (i < BO) { const o = i * BI; for (let q = 0; q < BI; q++) s += F[o + q] * r[BO + q]; }
    else if (i < BO + BI) { const q = i - BO; for (let x = 0; x < BO; x++) s += F[x * BI + q] * r[x]; }
    else if (hp === 0) { for (let q = 0; q < BI; q++) s += FH[q] * r[BO + q]; }
    else { for (let q = 0; q < BO; q++) s += FH[q] * r[q]; }
    return s;
  }
  const MS = new Float64Array(N);
  function terminal(nd, p, rOpp, out) {
    // p's entries only (the others have no reach for p)
    const lo = p === 0 ? 0 : BO, hi = p === 0 ? BO : BO + BI;
    for (let i = 0; i < N; i++) MS[i] = 0;
    for (let i = lo; i < hi; i++) MS[i] = mass(i, rOpp);
    if (hp === p) MS[hI] = mass(hI, rOpp);
    if (nd.type === 1) { const v = nd.fv[p]; for (let i = 0; i < N; i++) out[i] = MS[i] * v; return; }
    const T = P0 + nd.c0 + nd.c1, behind = eff - Math.max(nd.c0, nd.c1);
    if (p === 0) leaf.evalLeaf(null, rOpp, T, behind, board, out, null); else leaf.evalLeaf(rOpp, null, T, behind, board, null, out);
    // pot share → payoff: lose + (win − lose) × share (chip EV: share·T − chips put in)
    const W = nd.sv[3 * p], L = nd.sv[3 * p + 1], k = T > 0 ? (W - L) / T : 0;
    for (let i = 0; i < N; i++) out[i] = L * MS[i] + k * out[i];
  }
  let sumPairs = 0; for (let x = 0; x < BO; x++) for (let q = 0; q < BI; q++) sumPairs += w[0][x] * w[1][BO + q] * F[x * BI + q];
  const strength = new Float64Array(N); for (let x = 0; x < BO; x++) strength[x] = pre.eqO[x]; for (let x = 0; x < BI; x++) strength[BO + x] = pre.eqI[x]; strength[hI] = pre.eqH;
  const spec = { combos: { a, b, score }, w, wAct, P0, eff, heroIdx: hI, hp, seats, pre, leaf, strength, terminal, oppMass: mass, sumPairs,
    tree: { bets: [0.33, 0.75, 1.5], raises: [2.5], allIn: true, maxRaises: 3, line: M.line, extra: sizes || [], exactEnd: !!(sizes && sizes.length), start: M.start } };
  if (M.pay) { spec.pay = M.pay; spec.icm = M.icm; }
  return spec;
}
/* The hero's equity against the opponent's reach r (entries), and against the part that continues after a bet */
function heroEq(spec, r, cont) {
  const pre = spec.pre, BO = pre.BO, off = spec.hp === 0 ? BO : 0, n = pre.BH;
  let s = 0, m = 0;
  for (let q = 0; q < n; q++) { const x = r[off + q] * (cont ? cont[off + q] : 1) * pre.FH[q]; s += x * pre.EH[q]; m += x; }
  return m > 0 ? s / m : 0.5;
}

/* ---------- the decision ---------- */
function streetDecision(G, h, asm, sizes, opt) {
  opt = opt || {};
  const t0 = now(), b = Object.assign({}, STREET_BUDGET, opt.budget || {});
  const wantLock = !!(opt.lockType && opt.lockType !== PT.TYPES.reg);
  let spec = streetSpec(G, h, asm, sizes, false, wantLock, opt);
  if (!spec) return null;
  const lockReserve = wantLock ? Math.min(b.lockMs, b.maxMs / 3) : 0;
  const run = (sp, extra) => PT.riverSolve(Object.assign({}, sp, { maxIter: b.maxIter, minIter: Math.min(b.minIter || 0, b.maxIter), target: b.target, maxMs: Math.max(5, b.maxMs - lockReserve - (now() - t0)) }, extra || {}));
  let sol = run(spec), node = sol.nodeAt(spec.tree.line), rerooted = false;
  let v = node >= 0 ? sol.valuesAt(node, spec.heroIdx) : null;
  const rootMass = (() => { let s = 0; const w = spec.w[1 - spec.hp]; for (let i = 0; i < w.length; i++) s += w[i]; return s; })();
  const share = v && rootMass > 0 && Number.isFinite(v.oppMass) ? v.oppMass / rootMass : 0;
  if (!v || !(v.oppMass > rootMass * PT.REROOT_SHARE) || v.vals.some(x => !Number.isFinite(x))) {
    spec = streetSpec(G, h, asm, sizes, true, wantLock, opt);
    if (!spec) return null;
    sol = run(spec); node = 0; rerooted = true;
    v = sol.valuesAt(0, spec.heroIdx);
    if (!v || v.vals.some(x => !Number.isFinite(x))) return null;
  }
  /* equity now and when called, from the probe's exact equities (valuesAt's own figures assume showdown order), and
     how often a bet is folded to, with the hero's card removal (the compatible fractions) */
  const fix = (vv, s) => {
    if (!vv) return vv;
    const r = s.reachAt(node), ro = r[1 - spec.hp], nd = s.tree[node], off = spec.hp === 0 ? spec.pre.BO : 0, FH = spec.pre.FH;
    vv.eq = heroEq(spec, ro);
    vv.pFold = vv.pFold.slice(); vv.share = vv.share.slice();
    vv.acts.forEach((a, j) => {
      const kid = s.tree[nd.kids[j]];
      if (!(a.kind === 'bet' || a.kind === 'raise') || kid.type !== 0) { vv.share[j] = 0; vv.pFold[j] = 0; return; }
      const St = s.strategyAt(nd.kids[j]), N = ro.length, cont = new Float64Array(N); for (let i = 0; i < N; i++) cont[i] = 1 - St[i];
      vv.share[j] = heroEq(spec, ro, cont);
      let f = 0, m = 0; for (let q = 0; q < FH.length; q++) { const x = ro[off + q] * FH[q]; m += x; f += x * St[off + q]; } // fold is action 0
      vv.pFold[j] = m > 0 ? f / m : 0;
    });
    return vv;
  };
  fix(v, sol);
  let lockSol = null, lv = null;
  if (wantLock) {
    lockSol = PT.riverSolve(Object.assign({}, spec, { w: spec.wAct || spec.w, locked: { player: 1 - spec.hp, strat: PT.riverStyleLock(opt.lockType, sol, spec.strength) } },
      { maxIter: b.maxIter, minIter: Math.min(b.lockMinIter || 0, b.maxIter), target: b.target, maxMs: Math.max(5, b.maxMs - (now() - t0)) }));
    lv = fix(lockSol.valuesAt(node, spec.heroIdx), lockSol);
  }
  const ch = spec.hp === 0 ? v.c[0] : v.c[1];
  const toBB = vals => vals.map(x => PT.cfrToBB(spec, G, h, x, ch, v.c));
  return { spec, sol, node, v, rerooted, share, toBB, lockSol, lv, ms: now() - t0, pre: spec.pre };
}

/* The decision's lines to the end of the flop or turn (PT.solveLines), per combo: the solve plays buckets, so a combo's
   reach is its weight in the range the solve started from times the share of its bucket that takes the line. */
function streetLines(D) {
  const sp = D.spec, pre = sp.pre, BO = pre.BO;
  const toCombo = (q, r) => {
    const B = q === 0 ? pre.O : pre.I, off = q === 0 ? 0 : BO, w = sp.w[q], o = new Float32Array(PT.NC);
    for (const k of B.list) { const b = B.bk[k]; if (b >= 0 && w[off + b] > 0) o[k] = B.w[k] * r[off + b] / w[off + b]; }
    return o;
  };
  return PT.solveLines(D.sol, D.node, sp.seats, sp.w, nd => nd.type === 2 && Math.max(nd.c0, nd.c1) < sp.eff, toCombo, PT.REROOT_SHARE);
}

Object.assign(PT, { streetLines, streetSpec, streetDecision, streetLeaf, STREET_BUDGET, STREET_RHO, streetPrecompute: precomputed, streetBucketize: bucketize,
  streetCache: { clear: () => PRE.clear(), size: () => PRE.size, keys: () => [...PRE.keys()], delete: k => PRE.delete(k) } });
})(typeof window !== 'undefined' ? window : globalThis);
