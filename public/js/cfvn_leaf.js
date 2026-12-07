/* Optional neural leaf for the flop/turn solver (street_cfr.js): the contract a counterfactual-value network has to meet,
   and the adapter that turns such a model into the solver's leaf. No model ships with the app, so by default nothing
   here runs: PT.CFVN.available() is false and street_cfr.js keeps its own leaf. Works in browsers, workers and Node.

   ---- Tensor contract (one leaf evaluation; batch size 1, all float32) ----
     inputs
       boardFeatures  [1, 64]   0..51  the board cards, one-hot (card = 4·rank + suit, rank 0 = deuce, as core.js)
                                52..54 the street the leaf starts: [flop→turn, turn→river, river showdown] one-hot
                                55..58 count of each suit on the board / 5
                                59     board paired, 60 trips or better on board, 61 three to a flush, 62 four to a flush
                                63     reserved (0)
       pot            [1, 1]    the pot at the leaf, in big blinds
       effStack       [1, 1]    the effective stack still behind, in big blinds
       oopBuckets     [1, 128]  the out-of-position player's range over the fixed buckets below, summing to 1
       ipBuckets      [1, 128]  the same for the player in position
     outputs
       oopCFV         [1, 128]  for a hand in each OOP bucket, its expected share of the pot (0..1) against ipBuckets,
                                with play continuing on the later streets (both players at equilibrium)
       ipCFV          [1, 128]  the same for the IP buckets against oopBuckets
       A bucket with no weight in its own range may return anything finite; it is not read.
     Shares, not chips, keep the game constant-sum and the model independent of stake: the adapter multiplies by the
     opponent mass each solver entry faces (card removal included) and by the pot, exactly as the default leaf does.

   ---- Fixed buckets (the same for every spot, so a trained model sees a stable input layout) ----
     bucket(combo) = 32 · class + min(31, floor(32 · ehs))
       class: 0 weak air, 1 high-equity draw, 2 bluff-catcher, 3 strong value (street_cfr.js classes, from boardInfo)
       ehs:   boardInfo's hand strength with potential, 0..1
     So 4 × 32 = 128 buckets per player. Combos blocked by the board are left out.

   ---- Running a model ----
   The solver calls evalLeaf synchronously, thousands of times a solve; ONNX Runtime Web (WASM or WebGPU) answers
   with a Promise. A model therefore runs in its own worker; the solver worker writes the inputs into a
   SharedArrayBuffer, posts nothing, and blocks on Atomics.wait until the inference worker has written the outputs
   (Atomics.notify). That needs crossOriginIsolated, which server.js and the deploy headers provide. Register a
   model with PT.CFVN.register({ runSync(inputs) → { oopCFV, ipCFV }, name }): runSync gets the inputs above as
   Float32Arrays and returns Float32Array(128) outputs. Then grade with
     PT.streetDecision(G, h, asm, sizes, { leaf: pre => PT.cfvnLeaf(pre, model) })
   and nothing in the solver changes. */
(function (G0) {
'use strict';
const PT = G0.PT || (G0.PT = {});
const BB = 100, NBK = 128, NF = 64;
const CFVN_CONTRACT = {
  inputs: { boardFeatures: [1, NF], pot: [1, 1], effStack: [1, 1], oopBuckets: [1, NBK], ipBuckets: [1, NBK] },
  outputs: { oopCFV: [1, NBK], ipCFV: [1, NBK] },
  dtype: 'float32', buckets: NBK, features: NF, units: { pot: 'bb', effStack: 'bb', cfv: 'pot share 0..1' }
};
let MODEL = null;

function boardFeatures(board, out) {
  const f = out || new Float32Array(NF);
  f.fill(0);
  const ranks = new Array(13).fill(0), suits = [0, 0, 0, 0];
  for (const c of board) { f[c] = 1; ranks[c >> 2]++; suits[c & 3]++; }
  f[52 + Math.max(0, Math.min(2, board.length - 3))] = 1;
  for (let s = 0; s < 4; s++) f[55 + s] = suits[s] / 5;
  const mr = Math.max(...ranks), ms = Math.max(...suits);
  f[59] = mr >= 2 ? 1 : 0; f[60] = mr >= 3 ? 1 : 0; f[61] = ms >= 3 ? 1 : 0; f[62] = ms >= 4 ? 1 : 0;
  return f;
}
/* the fixed bucket of every live combo on this board (−1 for blocked combos) */
function fixedBuckets(board, st) {
  const bi = PT.boardInfo(board), fb = new Int16Array(PT.NC).fill(-1);
  for (const k of bi.live) {
    const hs = bi.hs[k], pot = bi.pot[k];
    const cls = hs >= 0.85 ? 3 : pot >= (st === 1 ? 0.25 : 0.15) ? 1 : hs >= 0.4 ? 2 : 0;
    fb[k] = 32 * cls + Math.min(31, Math.floor(32 * Math.max(0, bi.ehs[k])));
  }
  return fb;
}
/* A leaf for street_cfr.js from a model meeting the contract. pre: the solver's precomputed spot (its buckets, their
   combos and weights, and the compatible fractions F / FH). Each solver bucket spreads over the fixed buckets in
   proportion to the weight of its combos; values come back the same way. */
function cfvnLeaf(pre, model) {
  model = model || MODEL;
  if (!model || typeof model.runSync !== 'function') return null;
  const BO = pre.BO, BI = pre.BI, BH = pre.BH, N = BO + BI + 1, hI = N - 1, hp = pre.hp;
  const fb = fixedBuckets(pre.board, pre.st);
  // membership: M[e·NBK + f] = share of solver bucket e's weight that sits in fixed bucket f
  const memb = (B) => {
    const M = new Float64Array(B.n * NBK);
    for (const k of B.list) { const e = B.bk[k], f = fb[k]; if (e >= 0 && f >= 0) M[e * NBK + f] += B.w[k]; }
    for (let e = 0; e < B.n; e++) { let s = 0; for (let f = 0; f < NBK; f++) s += M[e * NBK + f]; if (s > 0) for (let f = 0; f < NBK; f++) M[e * NBK + f] /= s; }
    return M;
  };
  const MO = memb(pre.O), MI = memb(pre.I), mH = new Float64Array(NBK);
  if (pre.heroK >= 0 && fb[pre.heroK] >= 0) mH[fb[pre.heroK]] = 1;
  const feats = boardFeatures(pre.board), xO = new Float32Array(NBK), xI = new Float32Array(NBK), pot = new Float32Array(1), eff = new Float32Array(1);
  const spread = (reach, off, n, M, x) => {
    x.fill(0); let s = 0;
    for (let e = 0; e < n; e++) { const r = reach[off + e]; if (!(r > 0)) continue; for (let f = 0; f < NBK; f++) x[f] += r * M[e * NBK + f]; s += r; }
    if (s > 0) for (let f = 0; f < NBK; f++) x[f] /= s;
    return s;
  };
  const back = (cfv, M, e) => { let s = 0; for (let f = 0; f < NBK; f++) s += M[e * NBK + f] * cfv[f]; return s; };
  const F = pre.F, FH = pre.FH;
  let calls = 0;
  function evalLeaf(oopReach, ipReach, potChips, effBehind, board, outOOP, outIP) {
    pot[0] = potChips / BB; eff[0] = Math.max(0, effBehind) / BB;
    if (oopReach) spread(oopReach, 0, BO, MO, xO); else xO.fill(0);
    if (ipReach) spread(ipReach, BO, BI, MI, xI); else xI.fill(0);
    const y = model.runSync({ boardFeatures: feats, pot, effStack: eff, oopBuckets: xO, ipBuckets: xI }); calls++;
    if (outOOP) {
      // OOP entries: opponent mass (with card removal) × the model's share × pot
      for (let a = 0; a < BO; a++) { let m = 0; for (let b = 0; b < BI; b++) m += F[a * BI + b] * ipReach[BO + b]; outOOP[a] = m * back(y.oopCFV, MO, a) * potChips; }
      for (let i = BO; i < N; i++) outOOP[i] = 0;
      if (hp === 0) { let m = 0; for (let q = 0; q < BH; q++) m += FH[q] * ipReach[BO + q]; let s = 0; for (let f = 0; f < NBK; f++) s += mH[f] * y.oopCFV[f]; outOOP[hI] = m * s * potChips; }
    }
    if (outIP) {
      for (let i = 0; i < N; i++) outIP[i] = 0;
      for (let b = 0; b < BI; b++) { let m = 0; for (let a = 0; a < BO; a++) m += F[a * BI + b] * oopReach[a]; outIP[BO + b] = m * back(y.ipCFV, MI, b) * potChips; }
      if (hp === 1) { let m = 0; for (let q = 0; q < BH; q++) m += FH[q] * oopReach[q]; let s = 0; for (let f = 0; f < NBK; f++) s += mH[f] * y.ipCFV[f]; outIP[hI] = m * s * potChips; }
    }
  }
  return { evalLeaf, N, kind: 'cfvn', calls: () => calls, describe: () => `neural leaf (${model.name || 'CFVN'})` };
}
const CFVN = {
  available: () => !!MODEL,
  register: m => { if (m && typeof m.runSync !== 'function') throw new Error('a CFVN model needs runSync(inputs)'); MODEL = m || null; return !!MODEL; },
  model: () => MODEL
};
Object.assign(PT, { CFVN, CFVN_CONTRACT, cfvnLeaf, cfvnBoardFeatures: boardFeatures, cfvnFixedBuckets: fixedBuckets });
})(typeof window !== 'undefined' ? window : globalThis);
