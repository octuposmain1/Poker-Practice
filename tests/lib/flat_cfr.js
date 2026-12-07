/* Exact DCFR in plain JavaScript (f64) on the flat game the WebAssembly solver takes (public/js/wasm_solver.js builds
   it; solver-wasm/src/game.rs describes it): the reference tests/t_wasm.js checks the WebAssembly solver against.
   Written apart from both solvers: one river subtree per card that can come (no suit symmetry), terminal values by
   inclusion–exclusion over cards, the schedule of river_cfr.js (DCFR α 1.5, β 0, γ 3, strategy sums restarted on
   powers of 4, OOP's pass then IP's), the same exploitability. Slow; for test spots.

   flatCfr(PT, G), G = { nodes: [kind, player, first kid, kid count] per node (0 decision, 1 fold, 2 showdown,
   3 chance), kids, pay: six per node, cards: two per hand, w: [w0, w1], board: four or five cards, score: per hand
   on a five-card board (else from PT.eval2b), f32: keep regrets and strategy sums in 32-bit floats as the WebAssembly
   solver does (a diagnostic: how far f32 rounding alone moves a solution) } →
     iterate(count)        DCFR iterations
     t                     iterations run
     exploit(strats)       exploitability in chips per compatible pair of hands, of the average strategies, or of
                           strats: Map node id → Float64Array(k · N) for every decision node of the root street
                           (a turn game's river strategies then come from the average strategies)
     average(id)           a root-street decision node's average strategy, k · N
     nodeValues(id)        the counterfactual values of its actions for the player to act (both players on their
                           average strategies), k · N, as Solver::node_values returns them */
'use strict';
const ALPHA = 1.5, GAMMA = 3;

module.exports = function flatCfr(PT, G) {
  const nn = G.nodes.length / 4, N = G.cards.length / 2;
  const A = new Uint8Array(N), B = new Uint8Array(N);
  for (let i = 0; i < N; i++) { A[i] = G.cards[2 * i]; B[i] = G.cards[2 * i + 1]; }
  const W = [Float64Array.from(G.w[0]), Float64Array.from(G.w[1])];
  const T = [];
  for (let x = 0; x < nn; x++) {
    const k0 = G.nodes[4 * x + 2], kc = G.nodes[4 * x + 3];
    T.push({ kind: G.nodes[4 * x], p: G.nodes[4 * x + 1], kids: Array.from(G.kids.slice(k0, k0 + kc)), pay: Array.from(G.pay.slice(6 * x, 6 * x + 6)) });
  }
  const board = Array.from(G.board), river = board.length === 5;

  /* ---------- deals: the board's showdown order, and which hands hold the dealt card ---------- */
  function mkDeal(cards5, scoreOf, card) {
    const blocked = new Uint8Array(N), score = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      if (A[i] === card || B[i] === card) { blocked[i] = 1; continue; }
      score[i] = scoreOf ? scoreOf[i] : PT.eval2b(A[i], B[i], cards5);
    }
    const ord = [];
    for (let i = 0; i < N; i++) if (!blocked[i]) ord.push(i);
    ord.sort((x, y) => score[x] - score[y] || x - y);
    return { card, blocked, score, ord };
  }
  const deals = river ? [mkDeal(board, G.score ? Array.from(G.score) : null, -1)] : [];
  if (!river) for (let c = 0; c < 52; c++) if (!board.includes(c)) deals.push(mkDeal(board.concat([c]), null, c));
  // the root street's deal: the river's, or on the turn no card (folds only: the showdowns sit under chance nodes)
  const TURN = { card: -1, blocked: new Uint8Array(N), score: null, ord: [...Array(N).keys()] };
  const dealOf = d => (d < 0 ? (river ? deals[0] : TURN) : deals[d]);
  const divisor = river ? 1 : 52 - 4 - 4;

  const CW = new Float64Array(52), PF = new Float64Array(52);
  function fold(D, v, r, out) {
    let tot = 0; CW.fill(0);
    for (const j of D.ord) { const x = r[j]; tot += x; CW[A[j]] += x; CW[B[j]] += x; }
    out.fill(0);
    for (const i of D.ord) out[i] = v * (tot - CW[A[i]] - CW[B[i]] + r[i]);
  }
  function showdown(D, win, lose, tie, r, out) {
    const ord = D.ord, sc = D.score, m = ord.length, weak = new Float64Array(N);
    out.fill(0); PF.fill(0);
    let run = 0;
    for (let s = 0; s < m;) {
      let e = s; while (e < m && sc[ord[e]] === sc[ord[s]]) e++;
      for (let t = s; t < e; t++) { const i = ord[t]; weak[i] = run - PF[A[i]] - PF[B[i]]; }
      for (let t = s; t < e; t++) { const i = ord[t], x = r[i]; run += x; PF[A[i]] += x; PF[B[i]] += x; }
      s = e;
    }
    const tot = run; CW.set(PF); PF.fill(0); run = 0;
    for (let e = m; e > 0;) {
      let s = e - 1; while (s > 0 && sc[ord[s - 1]] === sc[ord[e - 1]]) s--;
      for (let t = s; t < e; t++) {
        const i = ord[t], all = tot - CW[A[i]] - CW[B[i]] + r[i], strong = run - PF[A[i]] - PF[B[i]];
        out[i] = weak[i] * win + strong * lose + (all - weak[i] - strong) * tie;
      }
      for (let t = s; t < e; t++) { const i = ord[t], x = r[i]; run += x; PF[A[i]] += x; PF[B[i]] += x; }
      e = s;
    }
  }

  /* ---------- regrets and strategy sums: one table per decision node and deal ---------- */
  const tabs = new Map();
  function tab(x, d) {
    const key = x * 64 + d + 1;
    let t = tabs.get(key);
    if (!t) { const k = T[x].kids.length, F = G.f32 ? Float32Array : Float64Array; t = { k, R: new F(k * N), S: new F(k * N) }; tabs.set(key, t); }
    return t;
  }
  function current(t) {
    const { k, R } = t, st = new Float64Array(k * N);
    for (let i = 0; i < N; i++) {
      let s = 0; for (let a = 0; a < k; a++) { const v = R[a * N + i]; if (v > 0) s += v; }
      for (let a = 0; a < k; a++) { const v = R[a * N + i]; st[a * N + i] = s > 0 ? (v > 0 ? v / s : 0) : 1 / k; }
    }
    return st;
  }
  function averageOf(t) {
    const { k, S } = t, cur = current(t), out = new Float64Array(k * N);
    for (let i = 0; i < N; i++) {
      let s = 0; for (let a = 0; a < k; a++) s += S[a * N + i];
      for (let a = 0; a < k; a++) out[a * N + i] = s > 0 ? S[a * N + i] / s : cur[a * N + i];
    }
    return out;
  }
  const zeroBlocked = (D, r) => { const o = Float64Array.from(r); for (let i = 0; i < N; i++) if (D.blocked[i]) o[i] = 0; return o; };

  let DP = 1, DN = 1, DS = 1;
  /* one CFR pass for player p below node x in deal d (−1: the turn's betting) */
  function cfr(x, p, rSelf, rOpp, d, out) {
    const nd = T[x];
    if (nd.kind === 1) return fold(dealOf(d), nd.pay[p], rOpp, out);
    if (nd.kind === 2) return showdown(dealOf(d), nd.pay[3 * p], nd.pay[3 * p + 1], nd.pay[3 * p + 2], rOpp, out);
    if (nd.kind === 3) {
      const acc = new Float64Array(N), v = new Float64Array(N);
      deals.forEach((D, dd) => { cfr(nd.kids[0], p, zeroBlocked(D, rSelf), zeroBlocked(D, rOpp), dd, v); for (let i = 0; i < N; i++) acc[i] += v[i]; });
      for (let i = 0; i < N; i++) out[i] = acc[i] / divisor;
      return;
    }
    const t = tab(x, d), k = t.k, st = current(t), vals = [];
    for (let a = 0; a < k; a++) vals.push(new Float64Array(N));
    if (nd.p === p) {
      for (let a = 0; a < k; a++) {
        const r = new Float64Array(N); for (let i = 0; i < N; i++) r[i] = rSelf[i] * st[a * N + i];
        cfr(nd.kids[a], p, r, rOpp, d, vals[a]);
      }
      for (let i = 0; i < N; i++) { let s = 0; for (let a = 0; a < k; a++) s += st[a * N + i] * vals[a][i]; out[i] = s; }
      for (let a = 0; a < k; a++) for (let i = 0; i < N; i++) {
        const j = a * N + i, r = t.R[j];
        t.R[j] = (r > 0 ? r * DP : r * DN) + vals[a][i] - out[i];
        t.S[j] = t.S[j] * DS + rSelf[i] * st[j];
      }
    } else {
      out.fill(0);
      for (let a = 0; a < k; a++) {
        const r = new Float64Array(N); for (let i = 0; i < N; i++) r[i] = rOpp[i] * st[a * N + i];
        cfr(nd.kids[a], p, rSelf, r, d, vals[a]);
        for (let i = 0; i < N; i++) out[i] += vals[a][i];
      }
    }
  }
  /* values with fixed strategies (fixed: root-street strategies to use instead of the averages); br: p best-responds */
  function walk(x, p, rOpp, d, out, br, fixed) {
    const nd = T[x];
    if (nd.kind === 1) return fold(dealOf(d), nd.pay[p], rOpp, out);
    if (nd.kind === 2) return showdown(dealOf(d), nd.pay[3 * p], nd.pay[3 * p + 1], nd.pay[3 * p + 2], rOpp, out);
    if (nd.kind === 3) {
      const acc = new Float64Array(N), v = new Float64Array(N);
      deals.forEach((D, dd) => { walk(nd.kids[0], p, zeroBlocked(D, rOpp), dd, v, br, fixed); for (let i = 0; i < N; i++) if (!D.blocked[i]) acc[i] += v[i]; });
      for (let i = 0; i < N; i++) out[i] = acc[i] / divisor;
      return;
    }
    const k = nd.kids.length, st = (d < 0 || river) && fixed && fixed.has(x) ? fixed.get(x) : averageOf(tab(x, d)), vals = [];
    for (let a = 0; a < k; a++) vals.push(new Float64Array(N));
    if (nd.p === p) {
      for (let a = 0; a < k; a++) walk(nd.kids[a], p, rOpp, d, vals[a], br, fixed);
      for (let i = 0; i < N; i++) {
        let s = br ? -Infinity : 0;
        for (let a = 0; a < k; a++) s = br ? Math.max(s, vals[a][i]) : s + st[a * N + i] * vals[a][i];
        out[i] = s;
      }
    } else {
      out.fill(0);
      for (let a = 0; a < k; a++) {
        const r = new Float64Array(N); for (let i = 0; i < N; i++) r[i] = rOpp[i] * st[a * N + i];
        walk(nd.kids[a], p, r, d, vals[a], br, fixed);
        for (let i = 0; i < N; i++) out[i] += vals[a][i];
      }
    }
  }
  const sumPairs = (() => {
    let tot = 0; CW.fill(0);
    for (let j = 0; j < N; j++) { tot += W[1][j]; CW[A[j]] += W[1][j]; CW[B[j]] += W[1][j]; }
    let s = 0; for (let i = 0; i < N; i++) s += W[0][i] * (tot - CW[A[i]] - CW[B[i]] + W[1][i]);
    return s;
  })();
  const D0 = river ? 0 : -1;

  const self = {
    t: 0, sumPairs, N,
    iterate(count) {
      for (let c = 0; c < count; c++) {
        const t = ++self.t;
        if (t > 1) {
          const tp = t - 1, pa = Math.pow(tp, ALPHA), reset = (t & (t - 1)) === 0 && (t & 0x55555555) !== 0;
          DP = pa / (pa + 1); DN = 0.5; DS = reset ? 0 : Math.pow(tp / t, GAMMA);
        }
        const out = new Float64Array(N);
        cfr(0, 0, W[0], W[1], D0, out);
        cfr(0, 1, W[1], W[0], D0, out);
      }
    },
    exploit(fixed) {
      let tot = 0;
      const br = new Float64Array(N), ev = new Float64Array(N);
      for (const p of [0, 1]) {
        walk(0, p, W[1 - p], D0, br, true, fixed); walk(0, p, W[1 - p], D0, ev, false, fixed);
        for (let i = 0; i < N; i++) tot += W[p][i] * (br[i] - ev[i]);
      }
      return sumPairs > 0 ? tot / (2 * sumPairs) : 0;
    },
    average(id) { return T[id].kind === 0 ? averageOf(tab(id, D0)) : null; },
    nodeValues(id) {
      const nd = T[id]; if (nd.kind !== 0) return null;
      const p = nd.p, path = [];
      (function find(x) { if (x === id) return true; const n = T[x]; if (n.kind !== 0) return false; for (let a = 0; a < n.kids.length; a++) { path.push([x, a]); if (find(n.kids[a])) return true; path.pop(); } return false; })(0);
      const ro = Float64Array.from(W[1 - p]);
      for (const [x, a] of path) if (T[x].p !== p) { const st = averageOf(tab(x, D0)); for (let i = 0; i < N; i++) ro[i] *= st[a * N + i]; }
      const k = nd.kids.length, out = new Float64Array(k * N), v = new Float64Array(N);
      for (let a = 0; a < k; a++) { walk(nd.kids[a], p, ro, D0, v, false, null); out.set(v, a * N); }
      return out;
    }
  };
  return self;
};
