/* Exact heads-up river solver: discounted CFR (DCFR) over a flat betting tree, vectorised over hand combos.
   Works in browsers, in the engine worker and in Node.

   PT.riverSolve(spec) → solution
     spec.combos   { a, b, score }: two cards and a showdown score per combo (higher wins); any order.
                   Both players share this list. A combo outside a player's range has weight 0 for them.
     spec.w        [wOOP, wIP]: starting weight per combo for each player.
     spec.P0       chips in the pot when the river starts; spec.eff  effective stack behind (chips).
     spec.tree     { bets: [pot fractions], raises: [x the bet faced], allIn, maxRaises,
                     line: [{ kind, to }] river actions already played (their sizes are added to the tree so the
                     current decision sits exactly on it), extra: [to] more sizes at the end of the line }
     spec.pay      optional (c0, c1, outcome) → [pay0, pay1] for general-sum terminals (ICM); outcome is
                   'f0' / 'f1' (that player folded), 'w0' / 'w1' (that player wins the showdown) or 't' (tie).
                   Default: chip EV relative to the river start (folder −c, winner P0 + c, tie P0 / 2).
     spec.locked   optional { player, strat(node) → Float64Array(nAct · N) } fixed strategies for one player.
     spec.maxIter (600) maxMs (120) target (0.002 of P0) checkEvery (25) minIter (0)
     spec.keepBest (true) return the best average strategy measured (exploitability is checked every checkEvery
                   iterations and at the stop) when the last one is worse; sol.bestAt is its iteration, sol.iters the
                   iterations run, and sol.expl / exploitPct belong to the strategy returned
     spec.engine   'js' to solve here; otherwise, when wasm_solver.js has a module loaded and no hook below is set,
                   the iterations run in WebAssembly (same tree, schedule, stopping rules and keep-best) and the average
                   strategies come back into this solution; sol.engine says which ran ('js', 'wasm-st', 'wasm-mt')
     spec.board    the five board cards (only checked by the WebAssembly solver)
   Hooks for other games on the same tree and kernels (street_cfr.js solves flop and turn decisions with them):
     spec.terminal(nd, p, rOpp, out)  replaces the fold / showdown kernels: player p's values at terminal nd given the
                   opponent's reach (nd.fv / nd.sv hold the payoffs computed as above, spec.pay included)
     spec.oppMass(i, rOpp)  the opponent mass entry i faces (default: reach that shares no card with combo i)
     spec.sumPairs  the total weight of compatible (OOP, IP) pairs, the exploitability's denominator
   With hooks the entries are kept in the given order when the scores already ascend.
   Terminal values use inclusion–exclusion over cards, so a showdown costs O(N) whatever the ranges.
   DCFR: α 1.5, β 0, γ 3, with the average strategy restarted on powers of 4 (iterations 4, 16, 64, 256). */
(function (G) {
'use strict';
const PT = G.PT || (G.PT = {});
const ALPHA = 1.5, GAMMA = 3;
const CARD_W = new Float64Array(52), PREF = new Float64Array(52), WIN_W = new Float64Array(1326);
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const DEF_TREE = { bets: [0.33, 0.75, 1.5], raises: [2.5], allIn: true, maxRaises: 4 };

/* ---------- Betting tree ---------- */
/* Nodes: type 0 decision (player p acts), 1 fold (player p folded), 2 showdown. c0 / c1: river chips put in. */
function buildTree(P0, eff, opt) {
  const o = Object.assign({}, DEF_TREE, opt || {}), line = o.line || [], extra = o.extra || [];
  const nodes = [];
  const r10 = x => Math.max(10, Math.round(x / 10) * 10);
  function add(nd) { nd.id = nodes.length; nodes.push(nd); return nd; }
  // st: { c: [c0, c1], p, cur, last, nr, x } — x: true once OOP has checked
  function node(st, li) {
    const c = st.c, p = st.p, q = 1 - p, cur = st.cur;
    const nd = add({ type: 0, p, c0: c[0], c1: c[1], acts: [], kids: [] });
    const onLine = li >= 0 && li < line.length ? line[li] : null, atEnd = li === line.length;
    const want = new Set();
    if (onLine && (onLine.kind === 'raise' || onLine.kind === 'bet')) want.add(Math.min(eff, Math.round(onLine.to)));
    if (atEnd) for (const t of extra) want.add(Math.min(eff, Math.round(t)));
    const std = !(atEnd && o.exactEnd); // exactEnd: only the given sizes where the line ends (the hero's own options)
    const facing = c[p] < cur;
    const acts = [];
    if (facing) {
      acts.push({ kind: 'fold' }, { kind: 'call', to: cur });
      if (cur < eff && st.nr < o.maxRaises) {
        const minTo = Math.min(eff, cur + Math.max(st.last, 10));
        const sz = new Set();
        if (std) { for (const m of o.raises) { const t = Math.max(minTo, r10(cur * m)); if (t < eff && t <= 0.8 * eff) sz.add(t); } if (o.allIn) sz.add(eff); }
        for (const t of want) if ((t >= minTo || atEnd) && t <= eff && t > cur) sz.add(t);
        for (const t of [...sz].sort((x, y) => x - y)) acts.push({ kind: 'raise', to: t });
      }
    } else {
      acts.push({ kind: 'check' });
      if (cur < eff) {
        const pot = P0 + c[0] + c[1], minTo = Math.min(eff, cur + 100);
        const sz = new Set();
        if (std) { for (const f of o.bets) { const t = Math.max(minTo, r10(cur + f * pot)); if (t < eff && t <= 0.8 * eff) sz.add(t); } if (o.allIn) sz.add(eff); }
        for (const t of want) if (t > cur && t <= eff) sz.add(t);
        for (const t of [...sz].sort((x, y) => x - y)) acts.push({ kind: 'bet', to: t });
      }
    }
    for (const a of acts) {
      const nli = onLine && sameAct(onLine, a) ? li + 1 : -1;
      let kid;
      if (a.kind === 'fold') kid = add({ type: 1, p, c0: c[0], c1: c[1] });
      else if (a.kind === 'call') { const cc = c.slice(); cc[p] = cur; kid = add({ type: 2, c0: cc[0], c1: cc[1] }); }
      else if (a.kind === 'check') kid = p === 0 ? node({ c, p: 1, cur, last: st.last, nr: st.nr }, nli) : add({ type: 2, c0: c[0], c1: c[1] });
      else { const cc = c.slice(); cc[p] = a.to; kid = node({ c: cc, p: q, cur: a.to, last: Math.max(a.to - cur, st.last), nr: st.nr + 1 }, nli); }
      nd.acts.push(a); nd.kids.push(kid.id);
    }
    return nd;
  }
  const s0 = o.start || { c: [0, 0], p: 0, cur: 0, last: 100, nr: 0 };
  node({ c: s0.c.slice(), p: s0.p, cur: s0.cur, last: s0.last, nr: s0.nr }, 0);
  return nodes;
}
const isAgg = k => k === 'bet' || k === 'raise';
function sameAct(x, a) {
  if (isAgg(x.kind) && isAgg(a.kind)) return Math.round(x.to) === a.to;
  return x.kind === a.kind;
}

/* ---------- Solver ---------- */
/* Hot loops copy what they use into locals first: V8 does not hoist closure-variable loads out of loops, which made
   the showdown kernel ten times slower. */
function riverSolve(spec) {
  const t0 = now();
  const N0 = spec.combos.a.length;
  // sort by score, ascending, and build tie groups
  const ord = [...Array(N0).keys()].sort((x, y) => spec.combos.score[x] - spec.combos.score[y]);
  const N = N0, ca = new Uint8Array(N), cb = new Uint8Array(N), sc = new Int32Array(N), back = new Int32Array(N);
  ord.forEach((k, i) => { ca[i] = spec.combos.a[k]; cb[i] = spec.combos.b[k]; sc[i] = spec.combos.score[k]; back[k] = i; });
  const gStart = new Int32Array(N), gEnd = new Int32Array(N);
  for (let i = 0; i < N;) { let j = i; while (j < N && sc[j] === sc[i]) j++; for (let t = i; t < j; t++) { gStart[t] = i; gEnd[t] = j; } i = j; }
  const W0 = [new Float64Array(N), new Float64Array(N)];
  for (let i = 0; i < N; i++) { W0[0][i] = +spec.w[0][ord[i]] || 0; W0[1][i] = +spec.w[1][ord[i]] || 0; }
  const P0 = spec.P0, eff = Math.max(0, spec.eff);
  const nodes = buildTree(P0, eff, spec.tree);
  const pay = spec.pay || null;
  /* terminal payoffs. fold: fv[p] value to p. showdown: sv[3p + 0 | 1 | 2] value to p when p wins | loses | ties */
  for (const nd of nodes) {
    if (nd.type === 1) nd.fv = Float64Array.from(pay ? pay(nd.c0, nd.c1, 'f' + nd.p) : nd.p === 0 ? [-nd.c0, P0 + nd.c0] : [P0 + nd.c1, -nd.c1]);
    else if (nd.type === 2) {
      let w0, w1, tt;
      if (pay) { w0 = pay(nd.c0, nd.c1, 'w0'); w1 = pay(nd.c0, nd.c1, 'w1'); tt = pay(nd.c0, nd.c1, 't'); }
      else { const s = nd.c0; w0 = [P0 + s, -s]; w1 = [-s, P0 + s]; tt = [P0 / 2, P0 / 2]; }
      nd.sv = Float64Array.from([w0[0], w1[0], tt[0], w1[1], w0[1], tt[1]]);
    }
  }
  // depth of every node; buffers are shared by all decision nodes at one depth (children run one after another)
  nodes[0].depth = 0; let maxDepth = 0, maxK = 1;
  for (const nd of nodes) if (nd.type === 0) { for (const c of nd.kids) nodes[c].depth = nd.depth + 1; maxDepth = Math.max(maxDepth, nd.depth); maxK = Math.max(maxK, nd.acts.length); }
  const valsPool = [], reachPool = [];
  for (let d = 0; d <= maxDepth; d++) { valsPool.push(new Float64Array(maxK * N)); reachPool.push(new Float64Array(N)); }
  const dec = nodes.filter(n => n.type === 0);
  for (const nd of dec) {
    const k = nd.acts.length;
    nd.k = k;
    nd.R = new Float64Array(k * N); nd.S = new Float64Array(k * N); nd.cur = new Float64Array(k * N); nd.avg = new Float64Array(k * N);
    nd.dirty = true; nd.lock = null;
    nd.vals = valsPool[nd.depth]; nd.view = []; for (let a = 0; a < k; a++) nd.view.push(nd.vals.subarray(a * N, (a + 1) * N));
    nd.rbuf = reachPool[nd.depth];
  }
  const lock = spec.locked || null;
  if (lock) for (const nd of dec) if (nd.p === lock.player) { nd.lock = Float64Array.from(lock.strat(nd, { N, ca, cb, sc, nodes })); nd.cur.set(nd.lock); nd.S.set(nd.lock); }
  const SUM = new Float64Array(N);

  /* ---------- terminal kernels: O(N) by inclusion–exclusion over cards ---------- */
  // out[i] = v × (opponent mass compatible with combo i)
  function evalFold(v, r, out) {
    const A = ca, B = cb, CW = CARD_W, n = N;
    CW.fill(0); let tot = 0;
    for (let i = 0; i < n; i++) { const x = r[i]; if (x !== 0) { tot += x; CW[A[i]] += x; CW[B[i]] += x; } }
    for (let i = 0; i < n; i++) out[i] = (tot - CW[A[i]] - CW[B[i]] + r[i]) * v;
  }
  function evalShowdown(win, lose, tie, r, out) {
    const A = ca, B = cb, GE = gEnd, GS = gStart, CW = CARD_W, PF = PREF, WW = WIN_W, n = N;
    // forward: compatible opponent mass in strictly weaker groups; afterwards PF holds every card's total weight
    PF.fill(0); let run = 0;
    for (let i = 0; i < n;) {
      const e = GE[i];
      for (let t = i; t < e; t++) WW[t] = run - PF[A[t]] - PF[B[t]];
      for (let t = i; t < e; t++) { const x = r[t]; if (x !== 0) { run += x; PF[A[t]] += x; PF[B[t]] += x; } }
      i = e;
    }
    const tot = run; CW.set(PF);
    // backward: strictly stronger groups. value = all·tie + weaker·(win − tie) + stronger·(lose − tie)
    const dw = win - tie, dl = lose - tie;
    PF.fill(0); run = 0;
    for (let i = n - 1; i >= 0;) {
      const s0 = GS[i];
      for (let t = s0; t <= i; t++) {
        const at = A[t], bt = B[t];
        out[t] = (tot - CW[at] - CW[bt] + r[t]) * tie + WW[t] * dw + (run - PF[at] - PF[bt]) * dl;
      }
      for (let t = s0; t <= i; t++) { const x = r[t]; if (x !== 0) { run += x; PF[A[t]] += x; PF[B[t]] += x; } }
      i = s0 - 1;
    }
  }
  const TERM = spec.terminal || null, OPPM = spec.oppMass || null;
  function terminal(nd, p, r, out) {
    if (TERM) return TERM(nd, p, r, out);
    if (nd.type === 1) evalFold(nd.fv[p], r, out);
    else { const o = 3 * p, v = nd.sv; evalShowdown(v[o], v[o + 1], v[o + 2], r, out); }
  }
  // regret matching, cached until the node's regrets change (discounting scales all positive regrets alike)
  function strat(nd) {
    if (nd.lock) return nd.lock;
    if (!nd.dirty) return nd.cur;
    nd.dirty = false;
    const k = nd.k, R = nd.R, cur = nd.cur, n = N, s = SUM;
    s.fill(0);
    for (let a = 0; a < k; a++) { const o = a * n; for (let i = 0; i < n; i++) { const x = R[o + i]; if (x > 0) s[i] += x; } }
    const u = 1 / k;
    for (let a = 0; a < k; a++) {
      const o = a * n;
      for (let i = 0; i < n; i++) { const t = s[i], x = R[o + i]; cur[o + i] = t > 0 ? (x > 0 ? x / t : 0) : u; }
    }
    return cur;
  }
  function avgStrat(nd, out) {
    if (nd.lock) { out.set(nd.lock); return out; }
    // a combo that never reaches the node keeps its current strategy (it has no average). strat() first: it uses SUM too
    const cur = strat(nd);
    const k = nd.k, S = nd.S, n = N, s = SUM;
    s.fill(0);
    for (let a = 0; a < k; a++) { const o = a * n; for (let i = 0; i < n; i++) s[i] += S[o + i]; }
    for (let a = 0; a < k; a++) { const o = a * n; for (let i = 0; i < n; i++) { const t = s[i]; out[o + i] = t > 0 ? S[o + i] / t : cur[o + i]; } }
    return out;
  }
  const refreshAvg = () => { for (const nd of dec) avgStrat(nd, nd.avg); };

  // DCFR discounts for the current iteration, applied as each node is updated (every node is visited once per pass)
  let DP = 1, DN = 1, DS = 1, RESET = false;
  /* CFR traversal for player p. rSelf / rOpp: reach of p's combos and of the opponent's. out: cfv of p's combos. */
  function cfr(id, p, rSelf, rOpp, out) {
    const nd = nodes[id];
    if (nd.type !== 0) return terminal(nd, p, rOpp, out);
    const k = nd.k, st = strat(nd), n = N, buf = nd.rbuf, kids = nd.kids, view = nd.view;
    if (nd.p === p) {
      for (let a = 0; a < k; a++) {
        const o = a * n;
        for (let i = 0; i < n; i++) buf[i] = rSelf[i] * st[o + i];
        cfr(kids[a], p, buf, rOpp, view[a]);
      }
      const v = nd.vals;
      for (let i = 0; i < n; i++) out[i] = st[i] * v[i];
      for (let a = 1; a < k; a++) { const o = a * n; for (let i = 0; i < n; i++) out[i] += st[o + i] * v[o + i]; }
      if (!nd.lock) {
        const R = nd.R, S = nd.S, dp = DP, dn = DN, ds = RESET ? 0 : DS;
        for (let a = 0; a < k; a++) {
          const o = a * n;
          for (let i = 0; i < n; i++) {
            const j = o + i, x = R[j];
            R[j] = (x > 0 ? x * dp : x * dn) + v[j] - out[i];
            S[j] = S[j] * ds + rSelf[i] * st[j];
          }
        }
        nd.dirty = true;
      }
    } else {
      out.fill(0);
      for (let a = 0; a < k; a++) {
        const o = a * n;
        for (let i = 0; i < n; i++) buf[i] = rOpp[i] * st[o + i];
        const v = view[a];
        cfr(kids[a], p, rSelf, buf, v);
        for (let i = 0; i < n; i++) out[i] += v[i];
      }
    }
  }
  /* Values with fixed average strategies: br false → p plays its average too; br true → p best-responds */
  function walk(id, p, rOpp, out, br) {
    const nd = nodes[id];
    if (nd.type !== 0) return terminal(nd, p, rOpp, out);
    const k = nd.k, st = nd.avg, n = N, kids = nd.kids, view = nd.view;
    if (nd.p === p) {
      for (let a = 0; a < k; a++) walk(kids[a], p, rOpp, view[a], br);
      const v = nd.vals;
      if (br) { for (let i = 0; i < n; i++) out[i] = v[i]; for (let a = 1; a < k; a++) { const o = a * n; for (let i = 0; i < n; i++) if (v[o + i] > out[i]) out[i] = v[o + i]; } }
      else { for (let i = 0; i < n; i++) out[i] = st[i] * v[i]; for (let a = 1; a < k; a++) { const o = a * n; for (let i = 0; i < n; i++) out[i] += st[o + i] * v[o + i]; } }
    } else {
      // walk may start below the root (valuesAt), so the reach buffer is local to this call
      const rr = new Float64Array(n); out.fill(0);
      for (let a = 0; a < k; a++) {
        const o = a * n; for (let i = 0; i < n; i++) rr[i] = rOpp[i] * st[o + i];
        const v = view[a]; walk(kids[a], p, rr, v, br);
        for (let i = 0; i < n; i++) out[i] += v[i];
      }
    }
  }
  const tmpA = new Float64Array(N), tmpB = new Float64Array(N);
  // Σ over card-compatible pairs of w0[i]·w1[j]
  const sumPairs = spec.sumPairs != null ? spec.sumPairs : (() => { evalFold(1, W0[1], tmpA); let s = 0; for (let i = 0; i < N; i++) s += W0[0][i] * tmpA[i]; return s; })();
  function exploit() {
    refreshAvg();
    // with one player locked, only the other one's gain from best-responding counts (the locked one is exploitable by design)
    let tot = 0, np = 0;
    for (const p of [0, 1]) {
      if (lock && p === lock.player) continue;
      walk(0, p, W0[1 - p], tmpA, true); walk(0, p, W0[1 - p], tmpB, false);
      let br = 0, ev = 0; for (let i = 0; i < N; i++) { br += W0[p][i] * tmpA[i]; ev += W0[p][i] * tmpB[i]; }
      tot += br - ev; np++;
    }
    return sumPairs > 0 ? tot / (np * sumPairs) : 0;
  }

  const maxIter = spec.maxIter || 600, maxMs = spec.maxMs == null ? 120 : spec.maxMs, target = (spec.target == null ? 0.002 : spec.target) * P0;
  const every = spec.checkEvery || 25, minIter = spec.minIter || 0;
  const keepBest = spec.keepBest !== false;
  let t = 0, expl = Infinity, stop = 'iterations', tExpl = 0, checkedAt = -1;
  /* keepBest: DCFR's average strategy can get worse for a while (for some dozens of iterations after the restart at 64,
     or while the current strategy swings), so the best average measured is kept and returned if the last is worse */
  let best = Infinity, bestAt = 0, snap = null;
  const keepIfBest = () => {
    if (!keepBest || !(expl < best)) return;
    best = expl; bestAt = t;
    if (!snap) snap = dec.map(nd => new Float64Array(nd.avg.length));
    for (let j = 0; j < dec.length; j++) snap[j].set(dec[j].avg);
  };
  /* WebAssembly (wasm_solver.js): the same loop on the same tree, when a module is loaded and no hook replaces the
     terminals; spec.engine 'js' keeps the solve here */
  let engine = 'js';
  const wr = spec.engine !== 'js' && !TERM && !OPPM && typeof PT.wasmRiver === 'function' && sumPairs > 0 && dec.length
    ? PT.wasmRiver(spec, { nodes, dec, N, ca, cb, sc, W0, lock, maxIter, maxMs, target, every, minIter, keepBest, t0 }) : null;
  if (wr) { t = wr.iters; expl = wr.expl; stop = wr.stop; bestAt = wr.bestAt; engine = wr.engine; }
  else if (sumPairs <= 0 || !dec.length) { expl = 0; stop = 'trivial'; }
  else {
    while (t < maxIter) {
      t++;
      // DCFR (α 1.5, β 0, γ 3): before iteration t is added, positive regrets × (t−1)^α / ((t−1)^α + 1), negative × 0.5,
      // the strategy sum × ((t−1) / t)^γ, and the strategy sum restarts on powers of 4
      if (t > 1) { const tp = t - 1, pa = Math.pow(tp, ALPHA); DP = pa / (pa + 1); DN = 0.5; DS = Math.pow(tp / t, GAMMA); RESET = (t & (t - 1)) === 0 && (t & 0x55555555) !== 0; }
      const ti = now();
      cfr(0, 0, W0[0], W0[1], tmpA);
      cfr(0, 1, W0[1], W0[0], tmpA);
      const tIt = now() - ti;
      if (t % every === 0 || t === maxIter) {
        if (t >= minIter) {
          const te = now(); expl = exploit(); tExpl = now() - te; checkedAt = t;
          if (expl <= target) { stop = 'target'; break; }
          keepIfBest();
        }
      }
      // the clock is read every iteration; stop early enough to measure the final strategy within the budget
      if (t >= minIter && t < maxIter && now() - t0 + tIt + (checkedAt === t ? 0 : tExpl || 2 * tIt) > maxMs) { stop = 'time'; break; }
    }
    if (checkedAt !== t) expl = exploit();
  }
  if (!wr) {
    refreshAvg();
    if (snap && best < expl) { for (let j = 0; j < dec.length; j++) dec[j].avg.set(snap[j]); expl = best; } else bestAt = t;
  }
  const ms = now() - t0;

  /* ---------- reading the solution ---------- */
  function nodeAt(lineIn) {
    let id = 0;
    for (const x of lineIn) {
      const nd = nodes[id]; if (nd.type !== 0) return -1;
      let j = -1;
      for (let a = 0; a < nd.k; a++) if (sameAct(x, nd.acts[a])) { j = a; break; }
      if (j < 0) return -1;
      id = nd.kids[j];
    }
    return id;
  }
  // opponent reach at node id (both players' average strategies along the path)
  function reachAt(id, p) {
    const path = []; (function find(x, acc) { if (x === id) { path.push(...acc); return true; } const nd = nodes[x]; if (nd.type !== 0) return false; for (let a = 0; a < nd.k; a++) if (find(nd.kids[a], acc.concat([[x, a]]))) return true; return false; })(0, []);
    const r = [W0[0].slice(), W0[1].slice()];
    for (const [x, a] of path) { const nd = nodes[x], st = nd.avg, rr = r[nd.p]; for (let i = 0; i < N; i++) rr[i] *= st[a * N + i]; }
    return r;
  }
  /* Values at decision node id for player p's combo (original index k): per action, the expected value relative to
     the river start (chips, or the pay units), conditional on reaching the node; plus the solver's frequencies */
  function valuesAt(id, kOrig) {
    const nd = nodes[id]; if (!nd || nd.type !== 0) return null;
    const p = nd.p, i = back[kOrig], r = reachAt(id, p), ro = r[1 - p];
    let wAll = 0; if (OPPM) wAll = OPPM(i, ro); else for (let j = 0; j < N; j++) if (ro[j] && ca[j] !== ca[i] && ca[j] !== cb[i] && cb[j] !== ca[i] && cb[j] !== cb[i]) wAll += ro[j];
    const out = new Float64Array(N), vals = [], freq = [], pFold = [], share = [];
    for (let a = 0; a < nd.k; a++) {
      walk(nd.kids[a], p, ro, out, false);
      vals.push(wAll > 0 ? out[i] / wAll : NaN);
      freq.push(nd.avg[a * N + i]);
      // the opponent's answer to a bet: how often it folds, and this combo's equity when it continues
      const kid = nodes[nd.kids[a]];
      if (kid.type === 0 && kid.p !== p && isAgg(nd.acts[a].kind)) {
        let f = 0, m = 0, wc = 0, eqc = 0;
        for (let j = 0; j < N; j++) {
          const x = ro[j]; if (!x || ca[j] === ca[i] || ca[j] === cb[i] || cb[j] === ca[i] || cb[j] === cb[i]) continue;
          const fj = kid.avg[j]; // fold is action 0 when facing a bet
          m += x; f += x * fj;
          const cont = x * (1 - fj); wc += cont; eqc += cont * (sc[i] > sc[j] ? 1 : sc[i] === sc[j] ? 0.5 : 0);
        }
        pFold.push(m > 0 ? f / m : 0); share.push(wc > 0 ? eqc / wc : 0);
      } else { pFold.push(0); share.push(0); }
    }
    // equity now against the opponent's reach here
    let eq = 0, mm = 0;
    for (let j = 0; j < N; j++) { const x = ro[j]; if (!x || ca[j] === ca[i] || ca[j] === cb[i] || cb[j] === ca[i] || cb[j] === cb[i]) continue; mm += x; eq += x * (sc[i] > sc[j] ? 1 : sc[i] === sc[j] ? 0.5 : 0); }
    return { p, acts: nd.acts.map(a => Object.assign({}, a)), vals, freq, pFold, share, eq: mm > 0 ? eq / mm : 0.5, oppMass: wAll, c: [nd.c0, nd.c1] };
  }
  // the player's whole strategy at a node, per original combo index: Float64Array(k · N0)
  function strategyAt(id) {
    const nd = nodes[id]; if (!nd || nd.type !== 0) return null;
    const out = new Float64Array(nd.k * N0);
    for (let k = 0; k < N0; k++) { const i = back[k]; for (let a = 0; a < nd.k; a++) out[a * N0 + k] = nd.avg[a * N + i]; }
    return out;
  }
  /* Every combo's values at decision node id for the player to act, in one pass per action: vals Float64Array(k · N0)
     per original combo index, conditional on reaching the node like valuesAt (NaN where no opponent hand is left that
     shares no card); mass: the opponent reach each combo faces there; reach: the player's own reach per combo */
  function nodeValues(id) {
    const nd = nodes[id]; if (!nd || nd.type !== 0) return null;
    const p = nd.p, r = reachAt(id), ro = r[1 - p], k = nd.k, card = new Float64Array(52);
    let tot = 0; for (let j = 0; j < N; j++) { const x = ro[j]; if (!x) continue; tot += x; card[ca[j]] += x; card[cb[j]] += x; }
    const out = new Float64Array(N), vals = new Float64Array(k * N0), mass = new Float64Array(N0), reach = new Float64Array(N0);
    // inclusion–exclusion: the combo itself shares both cards, so it is taken away twice and added back once
    for (let k0 = 0; k0 < N0; k0++) { const i = back[k0], m = OPPM ? OPPM(i, ro) : tot - card[ca[i]] - card[cb[i]] + ro[i]; mass[k0] = m > tot * 1e-12 ? m : 0; reach[k0] = r[p][i]; }
    for (let a = 0; a < k; a++) {
      walk(nd.kids[a], p, ro, out, false);
      for (let k0 = 0; k0 < N0; k0++) vals[a * N0 + k0] = mass[k0] > 0 ? out[back[k0]] / mass[k0] : NaN;
    }
    return { p, acts: nd.acts.map(a => Object.assign({}, a)), vals, strat: strategyAt(id), mass, reach };
  }
  return {
    iters: t, bestAt, ms, expl, exploitPct: P0 > 0 ? expl / P0 : 0, stop, engine, N, nodes: nodes.length, decisions: dec.length, sumPairs,
    tree: nodes.map(n => ({ type: n.type, p: n.p, c0: n.c0, c1: n.c1, acts: n.acts ? n.acts.map(a => Object.assign({}, a)) : null, kids: n.kids || null })),
    nodeAt, valuesAt, strategyAt, nodeValues, reachAt: id => reachAt(id).map(r => { const o = new Float64Array(N0); for (let k = 0; k < N0; k++) o[k] = r[back[k]]; return o; }),
    _internal: { nodes, back, ord, sc, ca, cb, N }
  };
}

/* ---------- NLHE: a heads-up river decision in a hand ---------- */
const BB = 100;
const comboOf = (x, y) => PT.CIDX[x * 52 + y];
/* Solver input for the hero's decision h in game G, from the river-start snapshot (G.riverStart).
   asm 'base' (balanced ranges) or 'act' (the opponents' real styles). sizes: the hero's option sizes (river chips
   committed after the action), used as the only sizes at the decision. reroot: solve from the decision itself with
   the ranges the trackers hold now, instead of from the start of the river. */
function riverSpec(G, h, asm, sizes, reroot, withAct) {
  const R = G.riverStart;
  if (!R || G.street !== 3) return null;
  const M = spotMoney(G, h, R, reroot);
  if (!M) return null;
  const seats = M.seats, hp = M.hp;
  const rngOf = m => reroot ? seats.map(s => (m === 'act' && G.trk.act[s]) || G.trk.base[s]) : [(m === 'act' && R.act[0]) || R.base[0], (m === 'act' && R.act[1]) || R.base[1]];
  const rng = rngOf(asm), rngA = withAct ? rngOf('act') : null;
  const dead = new Uint8Array(52); for (const c of G.board) dead[c] = 1;
  const hh = G.players[h].hand, heroK = hh ? comboOf(hh[0], hh[1]) : -1;
  const maxOf = w => { let m = 0; for (let k = 0; k < PT.NC; k++) if (w[k] > m) m = w[k]; return m; };
  const mx = rng.map(maxOf), mxA = rngA ? rngA.map(maxOf) : null;
  const inA = k => rngA && (rngA[0][k] > mxA[0] * 1e-4 || rngA[1][k] > mxA[1] * 1e-4);
  const bi = PT.boardInfo(G.board), keep = [];
  for (let k = 0; k < PT.NC; k++) { if (dead[PT.CA[k]] || dead[PT.CB[k]]) continue; if (rng[0][k] > mx[0] * 1e-4 || rng[1][k] > mx[1] * 1e-4 || k === heroK || inA(k)) keep.push(k); }
  const n = keep.length, a = new Uint8Array(n), b = new Uint8Array(n), score = new Int32Array(n), w0 = new Float64Array(n), w1 = new Float64Array(n);
  keep.forEach((k, i) => { a[i] = PT.CA[k]; b[i] = PT.CB[k]; score[i] = bi.score[k]; w0[i] = rng[0][k] > mx[0] * 1e-4 ? rng[0][k] : 0; w1[i] = rng[1][k] > mx[1] * 1e-4 ? rng[1][k] : 0; });
  const wAct = rngA ? [0, 1].map(j => Float64Array.from(keep, k => (rngA[j][k] > mxA[j] * 1e-4 ? rngA[j][k] : 0))) : null;
  const spec = { combos: { a, b, score }, w: [w0, w1], wAct, P0: M.P0, eff: M.eff, keep, heroIdx: keep.indexOf(heroK), hp, seats, board: G.board.slice(),
    tree: { bets: [0.33, 0.75, 1.5], raises: [2.5], allIn: true, maxRaises: 3, line: M.line, extra: sizes || [], exactEnd: !!(sizes && sizes.length), start: M.start } };
  if (M.pay) { spec.pay = M.pay; spec.icm = M.icm; }
  return spec;
}
/* The money side of a heads-up decision on the current street, from the snapshot S taken as the street began
   ({ oop, ip, stacks, pot }): the pot and effective stack at the start, the street's actions so far (sizes capped at
   the effective stack), or with reroot the state at the decision itself; and for ICM (prizes, more than two players)
   the payoff function, and for a raked cash game (G.rake) one that takes the rake from the winner. Shared by the river
   and street solvers. */
function spotMoney(G, h, S, reroot) {
  const seats = [S.oop, S.ip], hp = seats.indexOf(h), vp = 1 - hp;
  if (hp < 0 || G.players[seats[vp]].folded) return null;
  const hist = G.history.filter(x => x.street === G.street && x.kind !== 'post');
  const stacksNow = G.players.map(p => p.stack);
  /* Chips bet beyond what the other player can match go back to the bettor: they are not part of the game here, so
     bets are capped at the effective stack (and in the ICM stacks the excess stays with its owner). */
  let P0, eff, line, start = null, back = [0, 0];
  if (reroot) {
    const raw = seats.map(s => G.players[s].committed);
    eff = Math.min(stacksNow[seats[0]] + raw[0], stacksNow[seats[1]] + raw[1]);
    const c = raw.map(x => Math.min(x, eff));
    back = raw.map((x, j) => x - c[j]);
    P0 = PT.potOf(G) - raw[0] - raw[1];
    start = { c, p: hp, cur: Math.max(c[0], c[1]), last: Math.min(G.lastRaise, Math.max(c[0], c[1])), nr: G.nRaises };
    line = [];
  } else {
    P0 = S.pot; eff = Math.min(S.stacks[S.oop], S.stacks[S.ip]);
    line = hist.map(x => ({ kind: x.kind, to: Math.min(x.to, eff) }));
  }
  const M = { P0, eff, line, start, back, seats, hp };
  // ICM (prizes and more than two players): exact prize equity at every terminal, rescaled per player to chips at
  // the stack sizes where that player folds now (an affine change, which leaves the equilibrium unchanged)
  if (G.prizes && G.n > 2) {
    const base = reroot ? stacksNow.slice() : S.stacks.slice();
    if (reroot) { base[seats[0]] += back[0]; base[seats[1]] += back[1]; }
    const potNow = reroot ? PT.potOf(G) - back[0] - back[1] : S.pot;
    const cache = new Map();
    const icmAt = (st) => { const key = st.join(','); let v = cache.get(key); if (!v) { v = PT.icm(st, G.prizes); cache.set(key, v); } return v; };
    const startC = start ? start.c : [0, 0];
    const vec = (c0, c1, oc) => {
      const st = base.slice();
      st[seats[0]] -= c0 - startC[0]; st[seats[1]] -= c1 - startC[1];
      const pot = potNow + c0 - startC[0] + c1 - startC[1];
      if (oc === 'f0' || oc === 'w1') st[seats[1]] += pot; else if (oc === 'f1' || oc === 'w0') st[seats[0]] += pot; else { st[seats[0]] += pot / 2; st[seats[1]] += pot / 2; }
      return st;
    };
    const refs = [0, 1].map(j => { const st = vec(startC[0], startC[1], 'f' + j), up = st.slice(), dn = st.slice(), o = seats[1 - j];
      const d = Math.min(BB, st[o], st[seats[j]]); up[seats[j]] += d; up[o] -= d; dn[seats[j]] -= d; dn[o] += d;
      const e0 = icmAt(st)[seats[j]], m = d > 0 ? (icmAt(up)[seats[j]] - icmAt(dn)[seats[j]]) / (2 * d) : 0;
      return { e0, m: m > 1e-12 ? m : 1e-12 };
    });
    M.pay = (c0, c1, oc) => { const e = icmAt(vec(c0, c1, oc)); return [0, 1].map(j => (e[seats[j]] - refs[j].e0) / refs[j].m); };
    M.icm = { refs, vec, icmAt, prizes: G.prizes, total: G.prizes.reduce((s, x) => s + x, 0) };
  } else if (G.rake) {
    /* Rake (cash games, G.rake; a flop has been dealt, so every pot here is raked): the pot the winner takes, P0 and
       what both called (2 min(c0, c1); the rest of a bet goes back), loses rakeOf of itself. Values are chips relative
       to the street's start, as without rake. */
    const R = G.rake;
    M.rake = R;
    M.pay = (c0, c1, oc) => {
      const m = Math.min(c0, c1), r = PT.rakeOf(R, P0 + 2 * m);
      if (oc === 'f0' || oc === 'w1') return [-m, P0 + m - r];
      if (oc === 'f1' || oc === 'w0') return [P0 + m - r, -m];
      return [(P0 - r) / 2, (P0 - r) / 2];
    };
  }
  return M;
}
/* A player style folded into an equilibrium strategy, for nodelocking: facing a bet, the fold share is raised to the
   power T.call (a station folds less, a nit more) and bluff-raises scale with T.bluff; first in, bluffs (the weaker
   half of hands) scale with T.bluff. Value bets and value raises keep their equilibrium frequency. */
function styleLock(T, sol, strength) {
  const I = sol._internal;
  return (nd, info) => {
    const id = nd.id, k = nd.acts.length, N = info.N, out = new Float64Array(k * N);
    const base = I.nodes[id].avg;
    const facing = nd.acts[0].kind === 'fold';
    for (let i = 0; i < N; i++) {
      const hs = strength ? strength[i] : i / Math.max(1, N - 1), weak = hs < 0.5;
      if (facing) {
        let f = Math.pow(base[i], T.call), rs = 0;
        for (let a = 2; a < k; a++) { const x = base[a * N + i] * (weak ? T.bluff : 1); out[a * N + i] = x; rs += x; }
        if (f + rs > 1) { const z = (1 - f) / Math.max(rs, 1e-12); for (let a = 2; a < k; a++) out[a * N + i] *= Math.min(1, z); rs = Math.min(rs, 1 - f); }
        out[i] = f; out[N + i] = Math.max(0, 1 - f - rs);
      } else {
        let bs = 0;
        for (let a = 1; a < k; a++) { const x = base[a * N + i] * (weak ? T.bluff : 1); out[a * N + i] = x; bs += x; }
        if (bs > 1) { for (let a = 1; a < k; a++) out[a * N + i] /= bs; bs = 1; }
        out[i] = 1 - bs;
      }
    }
    return out;
  };
}
/* Solve the hero's heads-up river decision. Returns the solution, the node, the hero combo's values and how to
   turn them into big blinds from this point (fold = 0), or null when the spot is not a heads-up river. */
/* Re-root when the opponent reaches the decision with less than this share of its river-start range in the solve.
   Below PROVISIONAL_SHARE in the quick grade's solve, the line is rare enough that the converged solve may drop it
   and re-root where the quick grade did not, so the grade is marked provisional until the final grade lands.
   tests/t_reroot.js measures both: raising REROOT_SHARE does not make the quick and the final grade agree more often
   (their disagreements come from quick-solve shares of 5-10%, far above any threshold), and the band below 10%
   catches them while flagging about one river spot in twenty. */
const REROOT_SHARE = 1e-4, PROVISIONAL_SHARE = 0.1;
function riverDecision(G, h, asm, sizes, opt) {
  opt = opt || {};
  const wantLock = !!(opt.lockType && opt.lockType !== PT.TYPES.reg);
  let spec = riverSpec(G, h, asm, sizes, false, wantLock);
  if (!spec || spec.heroIdx < 0) return null;
  const run = (sp, extra) => PT.riverSolve(Object.assign({}, sp, { maxIter: 600, maxMs: 120, target: 0.002 }, extra || {}));
  let sol = run(spec, opt.solve), node = sol.nodeAt(spec.tree.line), rerooted = false;
  let v = node >= 0 ? sol.valuesAt(node, spec.heroIdx) : null;
  // the line left the tree, or the opponent almost never gets here in equilibrium: solve from the decision instead
  const rootMass = (() => { let s = 0; const w = spec.w[1 - spec.hp]; for (let i = 0; i < w.length; i++) s += w[i]; return s; })();
  // the opponent's reach at the decision as a share of its river-start range (0 when the line left the tree)
  const share = v && rootMass > 0 && Number.isFinite(v.oppMass) ? v.oppMass / rootMass : 0;
  if (!v || !(v.oppMass > rootMass * REROOT_SHARE) || v.vals.some(x => !Number.isFinite(x))) {
    spec = riverSpec(G, h, asm, sizes, true, wantLock);
    if (!spec || spec.heroIdx < 0) return null;
    sol = run(spec, opt.solve); node = 0; rerooted = true;
    v = sol.valuesAt(0, spec.heroIdx);
    if (!v || v.vals.some(x => !Number.isFinite(x))) return null;
  }
  let lockSol = null, lv = null;
  if (wantLock) {
    // the opponent's real-style range, frozen at its style-adjusted equilibrium strategy; the hero best-responds
    lockSol = run(Object.assign({}, spec, { w: spec.wAct || spec.w, locked: { player: 1 - spec.hp, strat: styleLock(opt.lockType, sol) } }), opt.lockSolve || opt.solve);
    lv = lockSol.valuesAt(node, spec.heroIdx);
  }
  const ch = spec.hp === 0 ? v.c[0] : v.c[1];
  const toBB = vals => vals.map(x => toBBOne(spec, G, h, x, ch, v.c));
  return { spec, sol, node, v, rerooted, share, toBB, lockSol, lv };
}
/* A value relative to the river start (or the reroot point) → big blinds won from this point, folding = 0 */
function toBBOne(spec, G, h, x, ch, c) {
  if (!spec.icm) return (x + ch) / BB; // x: final stack − stack at the river start; ch: hero chips in on the river
  const j = spec.hp, I = spec.icm, ref = I.refs[j];
  const eq = ref.e0 + ref.m * x;
  // the stacks if the hero folds here; one big blind's worth of prize equity there
  const st = I.vec(c[0], c[1], 'f' + j), o = spec.seats[1 - j], s = spec.seats[j];
  const d = Math.min(BB, st[o], st[s]), up = st.slice(), dn = st.slice(); up[s] += d; up[o] -= d; dn[s] -= d; dn[o] += d;
  const eF = I.icmAt(st)[s], m = d > 0 ? (I.icmAt(up)[s] - I.icmAt(dn)[s]) / (2 * d) : ref.m;
  return (eq - eF) / Math.max(m, 1e-12) / BB;
}

/* The lines of a heads-up solve from node to the end of its street, for the next street's balanced ranges (game.js
   applyHandoff). ends(nd): true at a node that ends the street with chips behind on both sides (the next street is
   played). Each line: path (the actions from node, as the game records them: seat i, kind with bets as 'raise', to),
   m (the share of each player's starting weight w that takes it, from the solve's average strategies) and r (both
   players' reach there per combo: toCombo(q, reach over the solve's hands) → Float32Array(NC)). Lines that less than
   minShare of either range takes are left out: their reach is the least converged part of the solve. */
function solveLines(sol, node, seats, w, ends, toCombo, minShare) {
  const lines = [], mass = w.map(x => { let s = 0; for (let i = 0; i < x.length; i++) s += x[i]; return s; });
  (function walk(id, path) {
    const nd = sol.tree[id];
    if (!nd) return;
    if (ends(nd)) {
      const r = sol.reachAt(id), m = [0, 1].map(q => { let s = 0; for (let i = 0; i < r[q].length; i++) s += r[q][i]; return mass[q] > 0 ? s / mass[q] : 0; });
      if (m[0] > minShare && m[1] > minShare) lines.push({ path, m, r: [toCombo(0, r[0]), toCombo(1, r[1])] });
      return;
    }
    if (nd.type !== 0) return;
    nd.acts.forEach((a, j) => walk(nd.kids[j], path.concat([{ i: seats[nd.p], kind: a.kind === 'bet' ? 'raise' : a.kind, to: a.to || 0 }])));
  })(node, []);
  return lines;
}

Object.assign(PT, { solveLines, REROOT_SHARE, PROVISIONAL_SHARE, riverSolve, riverTree: buildTree, riverSpec, riverDecision, riverStyleLock: styleLock, cfrSpotMoney: spotMoney, cfrToBB: toBBOne });
})(typeof window !== 'undefined' ? window : globalThis);
