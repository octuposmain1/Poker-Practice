/* The WebAssembly solver (solver-wasm/, built into pkg-st/ and pkg-mt/): loading with fallback, and the glue that runs
   the solvers' iterations in it. Works in browsers, in the engine worker and in Node (tests hand it a module).

   PT.wasmLoad({ base, mt, threads })  → Promise<status>. Loads pkg-mt/ (multi-threaded) when the page is cross-origin
                                     isolated and SharedArrayBuffer exists, else pkg-st/; a bundle that fails to load
                                     falls through to the next, and without either the pure-JS solvers stay in use.
                                     base: URL of the folder holding pkg-st/ and pkg-mt/. threads: pkg-mt's pool size
                                     (default: hardware threads − 2, at most 6; more stops paying off on rivers).
   PT.wasmWarm()                     a short river solve, so the first real one runs on fully compiled code and a
                                     started thread pool → its time in ms, or null with no module loaded
   PT.wasmUse(mod, kind, threads)    use an already-initialised module (Node tests); null goes back to the JS solvers
   PT.wasmStatus()                   → { ready, kind ('st' | 'mt'), threads, features, error, ms (load time) }
   PT.wasmRiver(spec, R)             riverSolve's hook: runs the DCFR loop of a river solve in WebAssembly with
                                     riverSolve's stopping rules and keep-best, and writes each decision node's average
                                     strategy back into R.dec; null when no module is loaded or the spot is not
                                     supported (the JS loop then runs). spec.engine 'js' keeps a solve in JS.
   PT.wasmTurnGame(spec)             the flat two-street game of a turn spot (below), for the solver and for tests
   PT.wasmTurnSpec(G, h, asm, sizes) a heads-up turn decision's spot (as riverSpec, river_cfr.js, makes a river's):
                                     the ranges as the turn began, every combo, the trees of TURN_TREES
   PT.wasmTurn(spec)                 → an exact turn solve (the turn's betting, every river card, the river's betting),
                                     or null with no module loaded. The caller frees it: sol.free().

   Turn spots. spec: { combos: { a, b }, w: [w0, w1], P0, eff, board (the four turn cards), tree (the turn's betting,
   as PT.riverTree takes it: line, extra, exactEnd, start included), riverTree (the river's betting; default: the
   turn's sizes), pay (c0, c1, outcome) → [pay0, pay1] as riverSolve takes it, with c0 / c1 the chips put in since
   the turn began, iso (true: merge suit-isomorphic river cards, exactly), compressed (false; true: 16-bit storage),
   maxIter (1000), maxMs (2000), target (0.002 of P0), checkEvery (25), minIter (0), keepBest (true), stall (0: off)
   and stallBelow (share of P0: stop when the best is at most this and has not improved for stall iterations),
   onCheck (runLoop's) }.
   Where the turn's betting ends without a fold the river is dealt (a chance node: every card that can come, each
   pair of hands seeing the 44 their cards and the board leave); after an all-in it goes straight to the showdown.
   The solution: { iters, bestAt, ms, expl, exploitPct, stop, engine, N, nodes, decisions, sumPairs, hands, dealt,
   solved, symmetry, memory, storage, tree (the turn's nodes: type 0 decision, 1 fold, 3 river dealt), nodeAt(line),
   strategyAt(id), reachAt(id), nodeValues(id), save(ids), free() }; nodeValues as riverSolve's (values in chips
   relative to the start of the turn, or the pay units), from the solver while it is not freed.
   PT.wasmTurnRestore(spec, saved)   → the same solution rebuilt from sol.save(ids) (figures, average strategies, the
                                     solver's values at nodes ids), with no solver behind it: the tests' reference cache

   The WebAssembly solve is the same algorithm as river_cfr.js (tree, schedule, update order, exploitability) in f32
   with SIMD; tests/t_wasm.js checks the two against each other. */
(function (G0) {
'use strict';
const PT = G0.PT || (G0.PT = {});
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const W = { mod: null, kind: null, threads: 1, features: '', error: null, loading: null, ms: null, lastError: null };

function status() {
  return { ready: !!W.mod, kind: W.kind, threads: W.threads, features: W.features, error: W.error, ms: W.ms, lastError: W.lastError };
}
function use(mod, kind, threads) {
  if (!mod) { Object.assign(W, { mod: null, kind: null, threads: 1, features: '' }); return status(); } // unload: JS solvers
  W.mod = mod; W.kind = kind || 'st'; W.threads = threads || 1;
  W.features = typeof mod.features === 'function' ? mod.features() : '';
  W.error = null;
  return status();
}
/* pkg-mt needs cross-origin isolation (COOP/COEP headers) for SharedArrayBuffer; its thread pool starts module
   workers (wasm-bindgen-rayon), so a browser without nested module workers falls back to pkg-st */
function load(opt) {
  if (W.loading) return W.loading;
  opt = opt || {};
  W.loading = (async () => {
    const t0 = now(), errs = [];
    const isolated = !!(G0.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined');
    const kinds = isolated && opt.mt !== false ? ['mt', 'st'] : ['st'];
    if (!isolated && opt.mt !== false) errs.push('mt: not cross-origin isolated');
    for (const kind of kinds) {
      try {
        const mod = await import(new URL(`pkg-${kind}/solver_wasm.js`, opt.base).href);
        await mod.default();
        let threads = 1;
        if (kind === 'mt') {
          const hc = (G0.navigator && G0.navigator.hardwareConcurrency) || 4;
          threads = Math.max(1, Math.min(opt.threads || Math.min(6, hc - 2), hc));
          await mod.initThreadPool(threads);
        }
        use(mod, kind, threads);
        if (errs.length) W.error = errs.join('; ');
        W.ms = now() - t0;
        return status();
      } catch (e) { errs.push(kind + ': ' + ((e && e.message) || e)); }
    }
    W.error = errs.join('; '); W.ms = now() - t0;
    return status();
  })();
  return W.loading;
}

/* ---------- the flat game ---------- */
/* river_cfr.js nodes → [kind, player, first child, child count] per node, the children, and six payoffs per node
   (fold: value to OOP, to IP; showdown: the river solver's sv layout) */
function flatTree(nodes) {
  const n = nodes.length, F = new Int32Array(4 * n), pay = new Float64Array(6 * n), kids = [];
  for (let x = 0; x < n; x++) {
    const nd = nodes[x];
    if (nd.type === 0) { F[4 * x] = 0; F[4 * x + 1] = nd.p; F[4 * x + 2] = kids.length; F[4 * x + 3] = nd.kids.length; for (const c of nd.kids) kids.push(c); }
    else if (nd.type === 1) { F[4 * x] = 1; F[4 * x + 1] = nd.p; pay[6 * x] = nd.fv[0]; pay[6 * x + 1] = nd.fv[1]; }
    else if (nd.type === 2) { F[4 * x] = 2; pay.set(nd.sv, 6 * x); }
    else { F[4 * x] = 3; F[4 * x + 2] = kids.length; F[4 * x + 3] = 1; kids.push(nd.kids[0]); }
  }
  return { nodes: F, kids: Int32Array.from(kids), pay };
}
/* A five-card board for a river solve: the spot's own, or (for games on made-up cards, like the clairvoyance test)
   any five cards no hand uses; null if there are none */
function riverBoard(spec, ca, cb) {
  const used = new Uint8Array(52);
  for (let i = 0; i < ca.length; i++) { if (ca[i] >= 52 || cb[i] >= 52) return null; used[ca[i]] = 1; used[cb[i]] = 1; }
  if (spec.board && spec.board.length === 5 && spec.board.every(c => !used[c])) return Uint8Array.from(spec.board);
  const b = [];
  for (let c = 0; c < 52 && b.length < 5; c++) if (!used[c]) b.push(c);
  return b.length === 5 ? Uint8Array.from(b) : null;
}
/* riverSolve's loop with the module doing the iterations: the same checks, clock and keep-best (river_cfr.js).
   Iterations run in chunks up to the next check (one call into the module, and one wake-up of its thread pool, per
   chunk); once an iteration's time is known a chunk is also cut short where riverSolve's clock rule would stop, so
   the time budget is kept as in JS. Optional, for turn solves: stall and stallBelow (chips; the stall stop), and
   onCheck({ t, expl (null at the first pace reading), best, ms, tIt, tExpl }), which may return a reason to stop
   (stop is then that reason, or 'abandoned'). */
function runLoop(S, o) {
  const { maxIter, maxMs, target, every, minIter, keepBest, t0 } = o, stall = o.stall || 0, stallBelow = o.stallBelow == null ? -Infinity : o.stallBelow;
  let t = 0, expl = Infinity, stop = 'iterations', tExpl = 0, checkedAt = -1, best = Infinity, bestAt = 0, snapped = false, tIt = 0;
  while (t < maxIter) {
    let n = Math.min((Math.floor(t / every) + 1) * every, maxIter) - t;
    if (!tIt) n = Math.min(n, 2); // measure first
    else {
      const room = Math.floor((maxMs - (now() - t0) - (tExpl || 2 * tIt)) / tIt);
      n = Math.min(n, Math.max(1, minIter - t, room));
    }
    const first = !tIt, ti = now(); S.iterate(n); tIt = (now() - ti) / n;
    t += n;
    // the caller's first look at the pace (expl null): setup done, the first iterations timed
    if (first && o.onCheck) { const why = o.onCheck({ t, expl: null, ms: now() - t0, tIt, tExpl: 0 }); if (why) { stop = typeof why === 'string' ? why : 'abandoned'; break; } }
    if (t % every === 0 || t === maxIter) {
      if (t >= minIter) {
        const te = now(); expl = S.exploitability(); tExpl = now() - te; checkedAt = t;
        if (expl <= target) { stop = 'target'; break; }
        if (keepBest && expl < best) { best = expl; bestAt = t; S.snapshot(); snapped = true; }
        /* stalled: the best is at or below stallBelow and has not improved for stall iterations (16-bit storage can level
           off just above a tight target; keep-best then returns the best) */
        if (stall && best <= stallBelow && t - bestAt >= stall) { stop = 'stalled'; break; }
        // the caller's look at the progress (turnDecision: give up on a tree that cannot reach keep in time)
        if (o.onCheck) { const why = o.onCheck({ t, expl, best, ms: now() - t0, tIt, tExpl }); if (why) { stop = typeof why === 'string' ? why : 'abandoned'; break; } }
      }
    }
    if (t >= minIter && t < maxIter && now() - t0 + tIt + (checkedAt === t ? 0 : tExpl || 2 * tIt) > maxMs) { stop = 'time'; break; }
  }
  if (checkedAt !== t) expl = S.exploitability();
  if (snapped && best < expl) { S.restore(); expl = best; } else bestAt = t;
  return { iters: t, expl, stop, bestAt };
}
/* R: riverSolve's internals { nodes, dec, N, ca, cb, sc, W0, lock, maxIter, maxMs, target, every, minIter, keepBest, t0 } */
function river(spec, R) {
  if (!W.mod) return null;
  const board = riverBoard(spec, R.ca, R.cb);
  if (!board) return null;
  const N = R.N, T = flatTree(R.nodes), cards = new Uint8Array(2 * N);
  for (let i = 0; i < N; i++) { cards[2 * i] = R.ca[i]; cards[2 * i + 1] = R.cb[i]; }
  let lp = -1, lockArr = new Float64Array(0);
  if (R.lock) {
    lp = R.lock.player;
    const parts = R.dec.filter(nd => nd.p === lp).map(nd => nd.lock);
    lockArr = new Float64Array(parts.reduce((s, x) => s + x.length, 0));
    let o = 0; for (const x of parts) { lockArr.set(x, o); o += x.length; }
  }
  let S;
  try { S = new W.mod.Solver(T.nodes, T.kids, T.pay, cards, Int32Array.from(R.sc), Float64Array.from(R.W0[0]), Float64Array.from(R.W0[1]), board, false, false, lp, lockArr); }
  catch (e) { W.lastError = (e && e.message) || String(e); return null; }
  try {
    const res = runLoop(S, R);
    const avg = S.average();
    let o = 0;
    for (const nd of R.dec) { const len = nd.k * N; nd.avg.set(avg.subarray(o, o + len)); o += len; }
    res.engine = 'wasm-' + W.kind;
    res.memory = S.memory_bytes();
    return res;
  } finally { S.free(); }
}

/* Every hand on a fixed dry board, a bet-raise-all-in tree, 40 iterations */
function warm() {
  if (!W.mod || typeof PT.riverSolve !== 'function' || typeof PT.eval2b !== 'function') return null;
  const board = [12 * 4, 11 * 4 + 1, 5 * 4 + 2, 2 * 4 + 3, 0], used = new Set(board), a = [], b = [], score = [];
  for (let x = 0; x < 52; x++) for (let y = x + 1; y < 52; y++) if (!used.has(x) && !used.has(y)) { a.push(x); b.push(y); score.push(PT.eval2b(x, y, board)); }
  const w = a.map(() => 1), t0 = now();
  PT.riverSolve({ combos: { a, b, score }, w: [w, w], P0: 10, eff: 40, board, tree: { bets: [0.66], raises: [3], allIn: true, maxRaises: 2 },
    maxIter: 40, maxMs: 1e9, target: 0, keepBest: false });
  return now() - t0;
}

/* ---------- turn games ---------- */
const isAgg = k => k === 'bet' || k === 'raise';
const sameAct = (x, a) => (isAgg(x.kind) && isAgg(a.kind) ? Math.round(x.to) === a.to : x.kind === a.kind);
function turnGame(spec) {
  const P0 = spec.P0, eff = Math.max(0, spec.eff), pay = spec.pay || null, T = spec.tree || {};
  const rOpt = spec.riverTree || { bets: T.bets, raises: T.raises, allIn: T.allIn, maxRaises: T.maxRaises };
  for (const k of Object.keys(rOpt)) if (rOpt[k] === undefined) delete rOpt[k];
  // c0 / c1: chips put in since the turn began
  const foldPay = (p, c0, c1) => Float64Array.from(pay ? pay(c0, c1, 'f' + p) : p === 0 ? [-c0, P0 + c0] : [P0 + c1, -c1]);
  const sdPay = (c0, c1) => {
    let w0, w1, tt;
    if (pay) { w0 = pay(c0, c1, 'w0'); w1 = pay(c0, c1, 'w1'); tt = pay(c0, c1, 't'); }
    else { const x = c0; w0 = [P0 + x, -x]; w1 = [-x, P0 + x]; tt = [P0 / 2, P0 / 2]; }
    return Float64Array.from([w0[0], w1[0], tt[0], w1[1], w0[1], tt[1]]);
  };
  // the turn's nodes keep riverTree's ids; a showdown there (the betting closed) becomes the river's chance node
  const turn = PT.riverTree(P0, eff, spec.tree);
  const nodes = turn.map(nd => ({ type: nd.type === 2 ? 3 : nd.type, p: nd.p || 0, c0: nd.c0, c1: nd.c1, acts: nd.acts || null, kids: nd.kids ? nd.kids.slice() : [], street: 0 }));
  for (let x = 0; x < turn.length; x++) {
    const nd = nodes[x];
    if (nd.type === 1) nd.pay = foldPay(nd.p, nd.c0, nd.c1);
    if (nd.type !== 3) continue;
    const effR = eff - Math.max(nd.c0, nd.c1), base = nodes.length;
    if (effR <= 0) { nodes.push({ type: 2, p: 0, c0: nd.c0, c1: nd.c1, acts: null, kids: [], street: 1, pay: sdPay(nd.c0, nd.c1) }); nd.kids = [base]; continue; }
    for (const r of PT.riverTree(P0 + nd.c0 + nd.c1, effR, rOpt)) {
      const c0 = nd.c0 + r.c0, c1 = nd.c1 + r.c1;
      nodes.push({ type: r.type, p: r.p || 0, c0, c1, acts: r.acts || null, kids: r.kids ? r.kids.map(k => k + base) : [], street: 1,
        pay: r.type === 1 ? foldPay(r.p, c0, c1) : r.type === 2 ? sdPay(c0, c1) : null });
    }
    nd.kids = [base];
  }
  const n = nodes.length, F = new Int32Array(4 * n), P = new Float64Array(6 * n), kids = [];
  nodes.forEach((nd, x) => {
    F[4 * x] = nd.type; F[4 * x + 1] = nd.p; F[4 * x + 2] = kids.length; F[4 * x + 3] = nd.kids.length;
    for (const c of nd.kids) kids.push(c);
    if (nd.pay) P.set(nd.pay, 6 * x);
  });
  return { nodes, turnNodes: turn.length, flat: { nodes: F, kids: Int32Array.from(kids), pay: P }, P0, eff };
}
/* The exact turn solve's betting: fewer sizes than a river solve's, since every river card has its own river tree */
const TURN_TREES = { turn: { bets: [0.33, 0.75], raises: [2.5], allIn: true, maxRaises: 2 }, river: { bets: [0.75], raises: [], allIn: true, maxRaises: 2 } };
/* reroot: the spot from the decision itself (the pot and bets as they stand, the tracked ranges now), as the river
   and street solvers re-root when the opponent almost never reaches the decision in equilibrium */
function turnSpec(G, h, asm, sizes, reroot) {
  const S = G.streetStart;
  if (!S || S.street !== 2 || G.street !== 2 || typeof PT.cfrSpotMoney !== 'function') return null;
  const M = PT.cfrSpotMoney(G, h, S, !!reroot);
  if (!M) return null;
  const rng = reroot ? M.seats.map(s => (asm === 'act' && G.trk.act[s]) || G.trk.base[s])
    : [(asm === 'act' && S.act[0]) || S.base[0], (asm === 'act' && S.act[1]) || S.base[1]];
  const dead = new Uint8Array(52); for (const c of G.board) dead[c] = 1;
  const hh = G.players[h].hand, heroK = hh ? PT.CIDX[hh[0] * 52 + hh[1]] : -1;
  const mx = rng.map(w => { let m = 0; for (let k = 0; k < PT.NC; k++) if (w[k] > m) m = w[k]; return m; });
  const keep = [];
  for (let k = 0; k < PT.NC; k++) { if (dead[PT.CA[k]] || dead[PT.CB[k]]) continue; if (rng[0][k] > mx[0] * 1e-4 || rng[1][k] > mx[1] * 1e-4 || k === heroK) keep.push(k); }
  const n = keep.length, a = new Uint8Array(n), b = new Uint8Array(n), w0 = new Float64Array(n), w1 = new Float64Array(n);
  keep.forEach((k, i) => { a[i] = PT.CA[k]; b[i] = PT.CB[k]; w0[i] = rng[0][k] > mx[0] * 1e-4 ? rng[0][k] : 0; w1[i] = rng[1][k] > mx[1] * 1e-4 ? rng[1][k] : 0; });
  const spec = { combos: { a, b }, w: [w0, w1], P0: M.P0, eff: M.eff, keep, heroIdx: keep.indexOf(heroK), hp: M.hp, seats: M.seats, board: G.board.slice(),
    tree: Object.assign({}, TURN_TREES.turn, { line: M.line, extra: sizes || [], exactEnd: !!(sizes && sizes.length), start: M.start }), riverTree: Object.assign({}, TURN_TREES.river) };
  if (M.pay) { spec.pay = M.pay; spec.icm = M.icm; }
  return spec;
}
function turnInputs(spec) {
  const N = spec.combos.a.length, G = turnGame(spec), cards = new Uint8Array(2 * N);
  for (let i = 0; i < N; i++) { cards[2 * i] = spec.combos.a[i]; cards[2 * i + 1] = spec.combos.b[i]; }
  return { N, G, cards, w0: Float64Array.from(spec.w[0], x => +x || 0), w1: Float64Array.from(spec.w[1], x => +x || 0) };
}
function turnSolve(spec) {
  if (!W.mod) return null;
  const t0 = now();
  const I = turnInputs(spec), G = I.G;
  let S;
  try { S = new W.mod.Solver(G.flat.nodes, G.flat.kids, G.flat.pay, I.cards, new Int32Array(0), I.w0, I.w1, Uint8Array.from(spec.board), !!spec.compressed, spec.iso !== false, -1, new Float64Array(0)); }
  catch (e) { W.lastError = (e && e.message) || String(e); throw e; }
  let res;
  try {
    res = runLoop(S, { maxIter: spec.maxIter || 1000, maxMs: spec.maxMs == null ? 2000 : spec.maxMs, target: (spec.target == null ? 0.002 : spec.target) * spec.P0,
      every: spec.checkEvery || 25, minIter: spec.minIter || 0, keepBest: spec.keepBest !== false, t0, onCheck: spec.onCheck || null,
      stall: spec.stall || 0, stallBelow: spec.stallBelow == null ? -Infinity : spec.stallBelow * spec.P0 });
  } catch (e) { S.free(); throw e; }
  const avg = S.average();
  const fig = { iters: res.iters, bestAt: res.bestAt, ms: now() - t0, expl: res.expl, stop: res.stop, engine: 'wasm-' + W.kind,
    sumPairs: S.sum_pairs(), hands: S.hands(), dealt: S.dealt_cards(), solved: S.solved_cards(), symmetry: S.symmetry(), memory: S.memory_bytes(), storage: S.storage_bytes() };
  let alive = true;
  return turnResult(spec, I, fig, avg, id => { if (!alive) throw new Error('turn solve already freed'); return S.node_values(id); },
    () => { if (alive) { alive = false; S.free(); } });
}
/* A turn solve put back from the parts its save(ids) returned (the accuracy harness's reference cache): the same
   object as the solve's, built by the same code, with values only at the saved nodes */
function turnRestore(spec, saved) {
  return turnResult(spec, turnInputs(spec), Object.assign({}, saved.fig, { restored: true }), saved.avg,
    id => { const v = saved.raw[id]; if (!v) throw new Error(`turn solve restored without node ${id}'s values`); return v; }, () => {});
}
/* the finished solve's reading: avg, every turn decision's average strategy (S.average(), f32); raw(id), the solver's
   values at a decision node */
function turnResult(spec, I, fig, avg, raw, free) {
  const { N, G, cards, w0, w1 } = I, P0 = spec.P0;
  const turnNodes = G.nodes.slice(0, G.turnNodes), dec = [];
  let o = 0;
  turnNodes.forEach((nd, id) => { if (nd.type !== 0) return; nd.k = nd.kids.length; nd.avg = Float64Array.from(avg.subarray(o, o + nd.k * N)); o += nd.k * N; dec.push(id); });
  function nodeAt(line) {
    let id = 0;
    for (const x of line) {
      const nd = turnNodes[id]; if (!nd || nd.type !== 0) return -1;
      const j = nd.acts.findIndex(a => sameAct(x, a)); if (j < 0) return -1;
      id = nd.kids[j];
    }
    return id;
  }
  function pathTo(id) {
    const acc = [];
    (function find(x) { if (x === id) return true; const nd = turnNodes[x]; if (!nd || nd.type !== 0) return false; for (let a = 0; a < nd.k; a++) { acc.push([x, a]); if (find(nd.kids[a])) return true; acc.pop(); } return false; })(0);
    return acc;
  }
  function reachAt(id) {
    const r = [Float64Array.from(w0), Float64Array.from(w1)];
    for (const [x, a] of pathTo(id)) { const nd = turnNodes[x], rr = r[nd.p]; for (let i = 0; i < N; i++) rr[i] *= nd.avg[a * N + i]; }
    return r;
  }
  function strategyAt(id) { const nd = turnNodes[id]; return nd && nd.type === 0 ? Float64Array.from(nd.avg) : null; }
  function nodeValues(id) {
    const nd = turnNodes[id]; if (!nd || nd.type !== 0) return null;
    const v = raw(id), p = nd.p, r = reachAt(id), ro = r[1 - p], card = new Float64Array(52);
    let tot = 0; for (let j = 0; j < N; j++) { const x = ro[j]; if (!x) continue; tot += x; card[cards[2 * j]] += x; card[cards[2 * j + 1]] += x; }
    const mass = new Float64Array(N), vals = new Float64Array(nd.k * N);
    for (let i = 0; i < N; i++) { const m = tot - card[cards[2 * i]] - card[cards[2 * i + 1]] + ro[i]; mass[i] = m > tot * 1e-12 ? m : 0; }
    for (let a = 0; a < nd.k; a++) for (let i = 0; i < N; i++) vals[a * N + i] = mass[i] > 0 ? v[a * N + i] / mass[i] : NaN;
    return { p, acts: nd.acts.map(a => Object.assign({}, a)), vals, strat: strategyAt(id), mass, reach: r[p] };
  }
  return Object.assign({}, fig, {
    exploitPct: P0 > 0 ? fig.expl / P0 : 0, N, nodes: G.nodes.length, decisions: dec.length,
    tree: turnNodes.map(nd => ({ type: nd.type, p: nd.p, c0: nd.c0, c1: nd.c1, acts: nd.acts ? nd.acts.map(a => Object.assign({}, a)) : null, kids: nd.type === 0 ? nd.kids.slice() : null })),
    nodeAt, strategyAt, reachAt, nodeValues,
    // what turnRestore needs to rebuild this object: the figures, the average strategies and the values at nodes ids
    save(ids) {
      const keep = {};
      for (const id of ids) if (turnNodes[id] && turnNodes[id].type === 0) keep[id] = Float32Array.from(raw(id));
      return { fig: Object.assign({}, fig), avg: Float32Array.from(avg), raw: keep };
    },
    free
  });
}

/* ---------- the exact turn decision (the deep grade) ---------- */
/* The trees of the deep turn grade, the first that fits taken (deepTree), all with 16-bit storage (a third of the f32
   store's bytes per entry, about as fast per entry):
     rich   the street solver's turn tree (33%, 75% and 150% bets, 2.5x raises, all-in, 3 raises) and the same sizes on
            every river card (2 raises): the accuracy reference's river tree (docs/accuracy, section 5). Only up to
            256 MB (its own maxBytes): single-threaded it runs about 0.94 ms per iteration per MB and needs 100 to 200
            iterations to reach the accepted 0.5% of the pot, so 256 MB fits the 60-second clock on one thread. Deep
            stacks make it 400 to 550 MB, a minute and more
     full   the same turn, a 75% bet and all-in on the river
     light  the lighter turn tree of TURN_TREES, the same river
   A tree with another after it gives up early when its own pace says it cannot reach the accepted exploitability in
   time, and the next tree that fits gets the time left (turnDecision). */
const DEEP_TREES = [
  { name: 'rich', turn: { bets: [0.33, 0.75, 1.5], raises: [2.5], allIn: true, maxRaises: 3 }, river: { bets: [0.33, 0.75, 1.5], raises: [2.5], allIn: true, maxRaises: 2 }, compressed: true, maxBytes: 256 * 1048576 },
  { name: 'full', turn: { bets: [0.33, 0.75, 1.5], raises: [2.5], allIn: true, maxRaises: 3 }, river: { bets: [0.75], raises: [], allIn: true, maxRaises: 2 }, compressed: true },
  { name: 'light', turn: TURN_TREES.turn, river: TURN_TREES.river, compressed: true }
];
/* The deep grade's re-solve of a rare line (turnDecision): below this share of the opponent's range reaching the
   decision (and above the re-root threshold, PT.REROOT_SHARE), for at most RESOLVE_MS */
const RESOLVE_SHARE = 0.05, RESOLVE_MS = 8000;
/* The pace rules of turnDecision, for a tree that has another after it. MIN_KEEP_ITERS: the fewest iterations a deep
   tree has needed to reach 0.5% of the pot (75, measured on 16 spots); when setup and that many iterations at the
   first measured pace exceed the clock, give up at once. PACE_SLACK: at each exploitability check from the second on,
   give up when reaching keep at the 1/t rate from the best so far would take more than this many times the clock (the
   1/t projection runs up to about twice too long: DCFR converges faster early on). STALL_ITERS: stop a solve whose
   best is within the target's double and has not improved for this many iterations (the strategy sums restart on
   powers of 4, which costs up to about 75 iterations). */
const MIN_KEEP_ITERS = 75, PACE_SLACK = 2, STALL_ITERS = 200;
/* The first deep tree from trees[from] on that fits: its estimated bytes at most maxBytes and the tree's own maxBytes.
   base: a turnSpec. → { spec (base on that tree, 16-bit as the tree says), tree, idx, bytes } or { fail } */
function deepTree(base, maxBytes, trees, from) {
  trees = trees || DEEP_TREES;
  let need = null;
  for (let ti = from || 0; ti < trees.length; ti++) {
    const tr = trees[ti], sp = Object.assign({}, base, { tree: Object.assign({}, base.tree, tr.turn), riverTree: Object.assign({}, tr.river), compressed: !!tr.compressed });
    const bytes = turnBytes(sp).bytes;
    if (bytes <= Math.min(maxBytes, tr.maxBytes || Infinity)) return { spec: sp, tree: tr, idx: ti, bytes };
    if (bytes > maxBytes) need = bytes;
  }
  return { fail: need == null ? 'no tree left to try' : `too big for memory (${Math.round(need / 1048576)} MB)` };
}
/* The suit symmetries the solver will use for a turn spot, as solver-wasm/src/iso.rs finds them: the permutations of
   the four suits that map the board onto itself and leave both players' weights unchanged (within 1e-9 of the
   largest), the hand list closed under them (hands added with weight 0), and the orbits of the river cards (one river
   instance is solved per orbit). With spec.iso false, or on a river, the identity alone.
   → { group (its size), hands (after the closure), orbits } */
const SUIT_PERMS = (() => {
  const out = [];
  for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) for (let c = 0; c < 4; c++) for (let d = 0; d < 4; d++)
    if (a !== b && a !== c && a !== d && b !== c && b !== d && c !== d) out.push([a, b, c, d]);
  return out;
})();
function turnSymmetry(spec) {
  const N = spec.combos.a.length, A = spec.combos.a, B = spec.combos.b, onB = new Uint8Array(52);
  for (const c of spec.board) onB[c] = 1;
  const free = 52 - spec.board.length;
  if (spec.iso === false || spec.board.length !== 4) return { group: 1, hands: N, orbits: free };
  const key = (x, y) => x < y ? x * 52 + y : y * 52 + x, ap = (c, p) => (c & ~3) | p[c & 3];
  const wt = [new Float64Array(2704), new Float64Array(2704)], tol = [0, 0];
  for (let i = 0; i < N; i++) for (let p = 0; p < 2; p++) {
    const x = +spec.w[p][i] || 0; wt[p][key(A[i], B[i])] = x; tol[p] = Math.max(tol[p], Math.abs(x));
  }
  tol[0] *= 1e-9; tol[1] *= 1e-9;
  const group = SUIT_PERMS.filter(p => {
    for (const c of spec.board) if (!onB[ap(c, p)]) return false;
    for (let x = 0; x < 52; x++) {
      if (onB[x]) continue;
      for (let y = x + 1; y < 52; y++) {
        if (onB[y]) continue;
        const k = key(x, y), k2 = key(ap(x, p), ap(y, p));
        if (Math.abs(wt[0][k] - wt[0][k2]) > tol[0] || Math.abs(wt[1][k] - wt[1][k2]) > tol[1]) return false;
      }
    }
    return true;
  });
  const listed = new Uint8Array(2704), ca = Array.from(A), cb = Array.from(B);
  for (let i = 0; i < N; i++) listed[key(A[i], B[i])] = 1;
  for (let i = 0; i < ca.length; i++) for (const p of group) {
    const x = ap(ca[i], p), y = ap(cb[i], p), k = key(x, y);
    if (!listed[k]) { listed[k] = 1; ca.push(x); cb.push(y); }
  }
  const seen = new Uint8Array(52);
  let orbits = 0;
  for (let c = 0; c < 52; c++) {
    if (onB[c] || seen[c]) continue;
    orbits++;
    for (const p of group) seen[ap(c, p)] = 1;
  }
  return { group: group.length, hands: ca.length, orbits };
}
/* Bytes a turn solve will hold, an upper bound before it is built: regrets, strategy sums and current strategies
   (f32) of every decision node for every hand, the river nodes once per orbit of river cards under the solver's suit
   symmetries (turnSymmetry), and as much again for keep-best's snapshot. With 16-bit storage (spec.compressed) a
   node's entry is a 16-bit regret and a 16-bit strategy sum and no current strategy (4 bytes instead of 12), plus
   one f32 scale each per node. → { bytes, nodes, symmetry (turnSymmetry's) } */
function turnBytes(spec) {
  const g = turnGame(spec), sym = turnSymmetry(spec), n = sym.hands, cards = sym.orbits;
  let k0 = 0, k1 = 0, d0 = 0, d1 = 0, chance = 0;
  for (const nd of g.nodes) {
    if (nd.type === 0) { if (nd.street === 0) { k0 += nd.kids.length; d0++; } else { k1 += nd.kids.length; d1++; } }
    else if (nd.type === 3 && nd.street === 0) chance++;
  }
  const copies = spec.keepBest === false ? 1 : 2, per = (spec.compressed ? 4 : 12) * copies;
  const scales = spec.compressed ? 8 * copies * (d0 + d1 * cards) : 0;
  // plus each river instance's two output rows, the orbits' hand maps, and a few MB of per-thread scratch
  return { bytes: per * n * (k0 + k1 * cards) + scales + 8 * n * chance * cards + 4 * n * (52 - spec.board.length) + 8e6, nodes: g.nodes.length, symmetry: sym };
}
/* The hero's all-in equity on the turn against each hand j of the spot (every river card neither holds), where w[j] */
function turnEquities(spec, i, w) {
  const a = spec.combos.a, b = spec.combos.b, N = a.length, ha = a[i], hb = b[i], bd = spec.board.slice(0, 4);
  const dead = new Uint8Array(52); for (const c of bd) dead[c] = 1; dead[ha] = dead[hb] = 1;
  const full = bd.concat([0]), hs = new Int32Array(52), eq = new Float64Array(N);
  for (let r = 0; r < 52; r++) if (!dead[r]) { full[4] = r; hs[r] = PT.eval2b(ha, hb, full); }
  for (let j = 0; j < N; j++) {
    if (!w[j] || a[j] === ha || a[j] === hb || b[j] === ha || b[j] === hb) continue;
    let s = 0, m = 0;
    for (let r = 0; r < 52; r++) {
      if (dead[r] || r === a[j] || r === b[j]) continue;
      full[4] = r; const vs = PT.eval2b(a[j], b[j], full);
      s += hs[r] > vs ? 1 : hs[r] === vs ? 0.5 : 0; m++;
    }
    eq[j] = m ? s / m : 0.5;
  }
  return eq;
}
/* A heads-up turn decision solved exactly: the turn's betting, every river card and the river's betting, read at the
   hero's node with valuesAt's fields (river_cfr.js), so the evaluator turns it into rows as it does a river's.
   As riverDecision does, a decision the opponent almost never reaches in equilibrium (or one off the tree) is solved
   again from the decision itself with the tracked ranges. A decision it reaches rarely (below RESOLVE_SHARE) is solved
   again from the decision with the first solve's own reach there. The solver is freed before this returns.
   opt: { solve: { maxMs (each solve), maxIter, target (share of the pot), checkEvery }, keep (the worst exploitability
   accepted, share of the pot), maxBytes, trees (DEEP_TREES), minShare (re-root when the opponent reaches the
   decision with at most this share of its range: 1e-4, as the other solvers), resolveShare, resolveMs (the rare-line
   re-solve: below this share, for at most this long; 0 turns it off) }.
   → { spec, sol (its figures; fellBack: null, or the first tree's figures when the clock stopped it short of keep
   and the next tree's solve was used), node, v, rerooted, resolved (null, or the re-solve's figures and whether its values
   were used), share, toBB, lockSol: null, lv: null, ms } or { fail: why } */
function turnDecision(G, h, asm, sizes, opt) {
  if (!W.mod) return { fail: 'no WebAssembly module' };
  opt = opt || {};
  const t0 = now(), so = opt.solve || {}, trees = opt.trees || DEEP_TREES, maxBytes = opt.maxBytes || 800 * 1048576;
  const keep = opt.keep == null ? 0.005 : opt.keep;
  // the spot on the first tree from trees[from] on that fits the memory budget (deepTree), with the solve settings
  const make = (reroot, from) => {
    const base = turnSpec(G, h, asm, sizes, reroot);
    if (!base || base.heroIdx < 0) return { fail: 'no exact turn spot' };
    const d = deepTree(base, maxBytes, trees, from);
    if (d.fail) return d;
    const sp = d.spec, target = so.target == null ? 0.002 : so.target;
    Object.assign(sp, { maxIter: so.maxIter || 3000, maxMs: so.maxMs == null ? 60000 : so.maxMs, target, checkEvery: so.checkEvery || 25, stall: STALL_ITERS, stallBelow: 2 * target });
    sp.trees = d.tree.name; sp.treeDef = d.tree; sp.treeIdx = d.idx; sp.bytes = d.bytes;
    return sp;
  };
  const solve = sp => { try { return PT.wasmTurn(sp); } catch (e) { return null; } };
  /* the spot solved on the first tree that fits. With a tree after it, that solve gives up when its pace says it cannot
     reach keep in time (MIN_KEEP_ITERS, PACE_SLACK); then, or when the clock stops it short of keep, the next tree that
     fits is solved in the time left (a smaller game, which converges sooner), and used if it reaches keep or gets
     closer. → { spec, sol, fellBack } or { fail } */
  const run = reroot => {
    const tRun = now();
    let sp = make(reroot, 0);
    if (sp.fail) return sp;
    const next = make(reroot, sp.treeIdx + 1), budget = sp.maxMs, keepC = keep * sp.P0;
    if (!next.fail) sp.onCheck = c => {
      if (c.expl == null) return c.ms + Math.max(0, MIN_KEEP_ITERS - c.t) * c.tIt > budget ? 'too slow' : false;
      if (c.t < 2 * sp.checkEvery || c.best <= keepC) return false;
      const tNeed = c.t * c.best / keepC; // the 1/t rate
      return c.ms + (tNeed - c.t) * (c.tIt + c.tExpl / sp.checkEvery) > PACE_SLACK * budget ? 'too slow' : false;
    };
    let sl = solve(sp), fellBack = null;
    if (!sl) return { fail: 'the solve failed: ' + (W.lastError || 'unknown') };
    const left = budget - (now() - tRun);
    if ((sl.stop === 'too slow' || !(sl.exploitPct <= keep)) && !next.fail && left > 0) {
      next.maxMs = left;
      const sl2 = solve(next);
      if (sl2 && (sl2.exploitPct <= keep || sl2.exploitPct < sl.exploitPct || sl.stop === 'too slow')) {
        fellBack = { from: sp.trees, exploitPct: sl.exploitPct, ms: sl.ms, iters: sl.iters, stop: sl.stop }; sl.free(); sp = next; sl = sl2;
      } else if (sl2) sl2.free();
    }
    return { spec: sp, sol: sl, fellBack };
  };
  const read = (sp, sol, node) => {
    const nd = sol.tree[node];
    if (!nd || nd.type !== 0 || nd.p !== sp.hp) return null;
    const N = sol.N, i = sp.heroIdx, nv = sol.nodeValues(node), ro = sol.reachAt(node)[1 - sp.hp];
    const a = sp.combos.a, b = sp.combos.b, ha = a[i], hb = b[i];
    const ok = j => ro[j] > 0 && a[j] !== ha && a[j] !== hb && b[j] !== ha && b[j] !== hb;
    const eqv = turnEquities(sp, i, ro);
    let mass = 0, eqS = 0;
    for (let j = 0; j < N; j++) if (ok(j)) { mass += ro[j]; eqS += ro[j] * eqv[j]; }
    const vals = [], freq = [], pFold = [], share = [];
    nd.kids.forEach((kidId, k) => {
      vals.push(nv.vals[k * N + i]); freq.push(nv.strat[k * N + i]);
      const kid = sol.tree[kidId];
      if (kid && kid.type === 0 && kid.p !== sp.hp && isAgg(nd.acts[k].kind)) {
        const St = sol.strategyAt(kidId); // fold is action 0 when facing a bet
        let f = 0, m = 0, wc = 0, ec = 0;
        for (let j = 0; j < N; j++) { if (!ok(j)) continue; const x = ro[j], fj = St[j]; m += x; f += x * fj; wc += x * (1 - fj); ec += x * (1 - fj) * eqv[j]; }
        pFold.push(m > 0 ? f / m : 0); share.push(wc > 0 ? ec / wc : 0);
      } else { pFold.push(0); share.push(0); }
    });
    return { p: nd.p, acts: nd.acts.map(x => Object.assign({}, x)), vals, freq, pFold, share, eq: mass > 0 ? eqS / mass : 0.5, oppMass: mass, c: [nd.c0, nd.c1] };
  };
  const figures = (sp, sol) => ({ iters: sol.iters, bestAt: sol.bestAt, stop: sol.stop, N: sol.N, nodes: sol.nodes, ms: sol.ms, engine: sol.engine,
    expl: sol.expl, exploitPct: sol.exploitPct, memory: sol.memory, hands: sol.hands, solved: sol.solved, dealt: sol.dealt, trees: sp.trees,
    // the bet sizes the solve used (the hero's own sizes come on top), for the grade's explanation
    sizes: { turn: { bets: sp.treeDef.turn.bets.slice(), allIn: !!sp.treeDef.turn.allIn }, river: { bets: sp.treeDef.river.bets.slice(), allIn: !!sp.treeDef.river.allIn } } });
  // the lines from a decision to the river card, with both players' reach there per combo (game.js applyHandoff)
  const linesOf = (sp, s, at) => { try { return PT.solveLines(s, at, sp.seats, sp.w, nd => nd.type === 3, (q, r) => { const o = new Float32Array(PT.NC); sp.keep.forEach((k, i) => { o[k] = r[i]; }); return o; }, PT.REROOT_SHARE); } catch (e) { return null; } };
  let first = run(false);
  if (first.fail) return first;
  let spec = first.spec, sol = first.sol, fellBack = first.fellBack;
  let node = sol.nodeAt(spec.tree.line), rerooted = false, v = node >= 0 ? read(spec, sol, node) : null, fig = figures(spec, sol);
  const reach = v && node > 0 ? sol.reachAt(node) : null;
  let lines = node >= 0 ? linesOf(spec, sol, node) : null;
  // the decision's strategy and reach, kept before the solve is freed (the grade's "Your strategy" grid, evaluate.js heroStrategy)
  const snapOf = (s, at) => { try { const St = s.strategyAt(at), R = s.reachAt(at); return St && R ? { node: at, St: Float64Array.from(St), R: [Float64Array.from(R[0]), Float64Array.from(R[1])] } : null; } catch (e) { return null; } };
  let snap = node >= 0 ? snapOf(sol, node) : null;
  sol.free();
  let rootMass = 0; for (const x of spec.w[1 - spec.hp]) rootMass += x;
  const share = v && rootMass > 0 && Number.isFinite(v.oppMass) ? v.oppMass / rootMass : 0;
  let resolved = null;
  if (!v || !(v.oppMass > rootMass * (opt.minShare == null ? PT.REROOT_SHARE : opt.minShare)) || v.vals.some(x => !Number.isFinite(x))) {
    const again = run(true);
    if (again.fail) return again;
    spec = again.spec; sol = again.sol; fellBack = again.fellBack;
    node = 0; rerooted = true; v = read(spec, sol, 0); fig = figures(spec, sol); lines = linesOf(spec, sol, 0); snap = snapOf(sol, 0);
    sol.free();
    if (!v || v.vals.some(x => !Number.isFinite(x))) return { fail: 'no values at the decision' };
  } else if (reach && share < (opt.resolveShare == null ? RESOLVE_SHARE : opt.resolveShare) && opt.resolveMs !== 0 && fig.exploitPct <= keep) {
    /* A rare line (1e-4 to 5% of the opponent's range): the whole-street solve weighs this decision by how often it is
       reached, so its values here are the least converged of the solve. Solve the decision again on its own, with
       both ranges set to this solve's reach there, over the same hands, for at most resolveMs; its values replace the
       whole-street ones only if it converges (docs/accuracy, section 5: JcTc on #3189714203 called for +0.09bb here,
       the reference folds; the re-solve folds). */
    const rs = make(true, spec.treeIdx); // the whole-street solve's tree
    if (!rs.fail) {
      Object.assign(rs, { keep: spec.keep.slice(), combos: { a: spec.combos.a.slice(), b: spec.combos.b.slice() }, w: [Float64Array.from(reach[0]), Float64Array.from(reach[1])], heroIdx: spec.heroIdx,
        maxMs: opt.resolveMs == null ? RESOLVE_MS : opt.resolveMs });
      const est = turnBytes(rs);
      const rsol = est.bytes <= maxBytes ? solve(rs) : null;
      if (rsol) {
        const rv = read(rs, rsol, 0), rfig = figures(rs, rsol), rlines = linesOf(rs, rsol, 0), rsnap = snapOf(rsol, 0);
        rsol.free();
        resolved = { used: false, iters: rfig.iters, exploitPct: rfig.exploitPct, ms: rfig.ms, nodes: rfig.nodes };
        // used only with every action of the whole-street decision on its root (the grade maps the options onto them)
        if (rv && !rv.vals.some(x => !Number.isFinite(x)) && rfig.exploitPct <= keep && v.acts.every(a => rv.acts.some(b => sameAct(a, b)))) {
          resolved.used = true; spec = rs; v = rv; node = 0; lines = rlines; snap = rsnap;
        }
      }
    }
  }
  if (!(fig.exploitPct <= keep)) return { fail: `not converged (${(fig.exploitPct * 100).toFixed(2)}% pot)`, sol: Object.assign(fig, { fellBack }) };
  const ch = v.c[spec.hp];
  const toBB = vals => vals.map(x => PT.cfrToBB(spec, G, h, x, ch, v.c));
  return { spec, sol: Object.assign(fig, { fellBack }), node, v, rerooted, resolved, share, toBB, lockSol: null, lv: null, lines, snap, ms: now() - t0 };
}

Object.assign(PT, { wasmLoad: load, wasmUse: use, wasmStatus: status, wasmRiver: river, wasmWarm: warm, wasmTurnGame: turnGame, wasmTurn: turnSolve, wasmTurnRestore: turnRestore, wasmTurnSpec: turnSpec, WASM_TURN_TREES: TURN_TREES, wasmFlatTree: flatTree, wasmRunLoop: runLoop, _wasm: W,
  wasmTurnDecision: turnDecision, wasmTurnBytes: turnBytes, wasmTurnSymmetry: turnSymmetry, wasmDeepTree: deepTree, WASM_DEEP_TREES: DEEP_TREES, WASM_RESOLVE: { share: RESOLVE_SHARE, ms: RESOLVE_MS }, WASM_PACE: { minKeepIters: MIN_KEEP_ITERS, slack: PACE_SLACK, stall: STALL_ITERS } });
})(typeof window !== 'undefined' ? window : globalThis);
