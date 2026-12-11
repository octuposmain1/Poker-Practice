/* Phase-5 verification: the WebAssembly solver (solver-wasm/, built into public/pkg-st and public/pkg-mt, driven by
   public/js/wasm_solver.js) against the JavaScript solvers.
   Usage: node tests/t_wasm.js [sections: all | comma list of 1-6] [--json out.json]
   Every check prints the numbers behind it, then PASS or FAIL. Exit code 1 if anything fails.
   Sections:
     1 the bundles: pkg-st loads with SIMD; pkg-mt is built for shared memory and threads; without a bundle (or without
       cross-origin isolation for pkg-mt) the loader reports why and the solvers stay in JavaScript
     2 river parity: river_cfr.js and the WebAssembly solver on the same real spots (chip EV and ICM) for the same
       iterations: exploitability, strategies (1e-2), and every hand's action values at the hero's node (|ΔEV| <
       0.02bb). A spot where regret matching sits on a near-tie amplifies any rounding: there the strategy and value
       bounds are 4 times the spread that nudging the JS solve's own weights by one part in a million causes
     3 river convergence: both solve each spot to 0.2% pot; the JS reference (tests/lib/flat_cfr.js) re-measures the
       WebAssembly strategies' exploitability; range values at the hero's node within 0.02bb; speed
     4 turn parity: the exact turn→river solve against the JS reference on real turn spots (chip EV and ICM). After one
       iteration (uniform play: the values depend on the game alone) every hand that reaches the hero's node agrees on
       every action (|ΔEV| < 0.02bb) and the exploitability to 1e-4; after 3 and 8 the exploitability still agrees,
       while hand by hand the two trajectories separate: regret matching sits on exact ties that f32 and f64 round
       apart (the solver's own spread from summing in another order is shown beside it). Merging suit-isomorphic river
       cards is lossless (after one iteration to rounding; after 3 the exploitability within 1e-4, or 4 times the
       spread a one-in-a-million nudge of the weights causes in the solve without merging).
     5 turn convergence and timing: the exact turn solve and the reference, each run to 0.2% pot with the same stopping
       rule, have range values within 0.02bb (a real spot with the shipped trees among them); exact turn solves on real
       spots: time and iterations to 0.2% pot, memory
     6 determinism: the same solve twice gives the same bits
   Node runs the single-threaded bundle; pkg-mt needs a cross-origin-isolated browser (docs/phase5/README.md). */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm'), os = require('os');
const { pathToFileURL } = require('url');
const args = process.argv.slice(2), jsonAt = args.indexOf('--json'), jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
const SECT = args[0] && args[0] !== 'all' ? new Set(args[0].split(',')) : null;
const want = k => !SECT || SECT.has(String(k));
const ROOT = path.resolve(__dirname, '..'), PUB = path.join(ROOT, 'public'), JS = path.join(PUB, 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'wasm_solver'];
function engine() {
  const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, URL }; ctx.globalThis = ctx; vm.createContext(ctx);
  for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
  ctx.PT.initStrategy();
  return ctx.PT;
}
const PT = engine();
const flatCfr = require('./lib/flat_cfr.js'), SP = require('./lib/spots.js')(PT);
const BB = 100, pc = x => (100 * x).toFixed(3) + '%', bb = x => x.toFixed(4) + 'bb', ex = x => x.toExponential(1);
let pass = 0, fail = 0; const failed = [], M = {};
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const T0 = Date.now(), lap = () => ((Date.now() - T0) / 1000).toFixed(1) + 's';
const quant = (xs, q) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };
const median = xs => quant(xs, 0.5), maxOf = xs => xs.reduce((m, x) => Math.max(m, x), 0);
const sizesOf = E => E.opts.filter(o => o.kind === 'raise').map(o => o.to);
const tag = (s, G) => `#${s.seed} ${G.n}-handed ${G.cfg.format}${G.prizes ? ' ICM' : ''}`;

/* the wasm file's memory: imported or defined, its flags (bit 1: shared) and maximum pages */
function wasmMemory(file) {
  const b = fs.readFileSync(file); let p = 8;
  const leb = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; };
  const name = () => { const l = leb(), t = b.slice(p, p + l).toString(); p += l; return t; };
  const limits = () => { const flags = b[p++], min = leb(), max = flags & 1 ? leb() : null; return { flags, min, max }; };
  let mem = null, atomics = false;
  while (p < b.length) {
    const id = b[p++], len = leb(), end = p + len;
    if (id === 2) {
      const cnt = leb();
      for (let i = 0; i < cnt; i++) {
        name(); name(); const kind = b[p++];
        if (kind === 0) leb(); else if (kind === 1) { p++; limits(); } else if (kind === 2) mem = Object.assign({ imported: true }, limits()); else if (kind === 3) p += 2; else break;
      }
    } else if (id === 5) { leb(); mem = Object.assign({ imported: false }, limits()); }
    else if (id === 10) { for (let q = p; q < end - 1; q++) if (b[q] === 0xfe && b[q + 1] <= 0x4e) { atomics = true; break; } }
    p = end;
  }
  return { mem, atomics };
}

/* river spots (as tests/t_cfr.js §2) and turn spots */
const riverSpots = () => [
  ...SP.spots(3, 6, k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false }), 31000, G => SP.nLive(G) === 2),
  ...SP.spots(3, 3, { format: 'mtt', stage: 'bubble', tableSize: 9 }, 47000, G => SP.nLive(G) === 2 && G.n === 4 && !!G.prizes)];
const turnOpt = k => (k < 4 ? { format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false } : { format: 'mtt', stage: 'bubble', tableSize: 9 });
let TURNS = null;
const turnSpots = () => TURNS || (TURNS = SP.spots(2, 6, turnOpt, 52000, G => SP.nLive(G) === 2 && (G.prizes ? G.n === 4 : !G.prizes)));
const bySeed = (list, seed) => list.find(s => s.seed === seed);

/* range value at a node: Σ reach · mass · Σ_a strat · value / Σ reach · mass (the player's own average strategy) */
function rangeValue(NV) {
  const k = NV.acts.length, N = NV.mass.length; let v = 0, w = 0;
  for (let i = 0; i < N; i++) {
    const m = NV.mass[i], r = NV.reach[i]; if (!(m > 0) || !(r > 0)) continue;
    let e = 0; for (let a = 0; a < k; a++) e += NV.strat[a * N + i] * NV.vals[a * N + i];
    v += r * m * e; w += r * m;
  }
  return w > 0 ? v / w : 0;
}
/* largest |Δ| between two nodeValues, over every hand facing some opponent mass (all), over the actions both
   solutions play at least 5% (played), and split by the player's own reach to the node: hands that reach it (reached)
   and hands that never do (unreached: no strategy sums anywhere below, so they play regret matching on their current
   regrets, which early on sits on exact ties between actions; see §4) */
function evGap(A, B) {
  const k = A.acts.length, N = A.mass.length; let all = 0, played = 0, reached = 0, unreached = 0;
  for (let i = 0; i < N; i++) {
    if (!(A.mass[i] > 0) || !(B.mass[i] > 0)) continue;
    const own = A.reach[i] > 0 && B.reach[i] > 0;
    for (let a = 0; a < k; a++) {
      const j = a * N + i, d = Math.abs(A.vals[j] - B.vals[j]);
      if (!Number.isFinite(d)) continue;
      all = Math.max(all, d);
      if (own) reached = Math.max(reached, d); else unreached = Math.max(unreached, d);
      if (A.strat[j] >= 0.05 && B.strat[j] >= 0.05) played = Math.max(played, d);
    }
  }
  return { all, played, reached, unreached };
}
function stratGap(A, B, ids) {
  let d = 0;
  for (const id of ids) { const x = A.strategyAt(id), y = B.strategyAt(id); for (let j = 0; j < x.length; j++) d = Math.max(d, Math.abs(x[j] - y[j])); }
  return d;
}
const decIds = sol => sol.tree.map((n, id) => (n.type === 0 ? id : -1)).filter(id => id >= 0);
/* the weights scaled by 1 ± 5e-7 (a fixed pseudo-random pattern): input noise at the level of rounding, to measure how
   far a spot's own solve moves under it */
function nudged(w, seed) {
  let x = (seed >>> 0) || 1; const u = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
  return w.map(a => Float64Array.from(a, v => v * (1 + 1e-6 * (u() - 0.5))));
}

(async function main() {
  /* ========== 1. Bundles and fallback ========== */
  const st = await import(pathToFileURL(path.join(PUB, 'pkg-st', 'solver_wasm.js')).href);
  st.initSync({ module: fs.readFileSync(path.join(PUB, 'pkg-st', 'solver_wasm_bg.wasm')) });
  PT.wasmUse(st, 'st', 1);
  if (want(1)) {
    console.log('\n== 1. Bundles and fallback ==');
    const fst = st.features();
    ok(/simd128/.test(fst) && !/threads/.test(fst) && typeof st.Solver === 'function', `1 pkg-st loads in Node (${(fs.statSync(path.join(PUB, 'pkg-st', 'solver_wasm_bg.wasm')).size / 1024).toFixed(0)} KB): features "${fst}"`);
    const mtWasm = path.join(PUB, 'pkg-mt', 'solver_wasm_bg.wasm'), mtJs = path.join(PUB, 'pkg-mt', 'solver_wasm.js');
    const mm = wasmMemory(mtWasm), mjs = fs.readFileSync(mtJs, 'utf8');
    const helper = (fs.readdirSync(path.join(PUB, 'pkg-mt', 'snippets')).map(d => path.join(PUB, 'pkg-mt', 'snippets', d, 'src', 'workerHelpers.no-bundler.js')).find(f => fs.existsSync(f)));
    ok(!!mm.mem && mm.mem.imported && (mm.mem.flags & 2) && mm.mem.max > 0 && mm.mem.max <= 16384 && mm.atomics && /initThreadPool/.test(mjs) && !!helper,
      `1 pkg-mt (${(fs.statSync(mtWasm).size / 1024).toFixed(0)} KB): imports a shared memory (flags ${mm.mem && mm.mem.flags}, max ${mm.mem && mm.mem.max} pages = ${mm.mem && (mm.mem.max * 64 / 1024).toFixed(0)} MB), uses atomics, exports initThreadPool, ships its worker helper`);
    // a fresh engine without a bundle: the loader explains, and the river solver stays in JS
    const P2 = engine(), empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-wasm-'));
    const s2 = await P2.wasmLoad({ base: pathToFileURL(empty + path.sep).href });
    fs.rmSync(empty, { recursive: true, force: true });
    const R = riverSpots()[0], G = R.G, E = PT.evaluate(G, G.hero), spec = PT.riverSpec(G, G.hero, 'base', sizesOf(E), false, false);
    const a = P2.riverSolve(Object.assign({}, spec, { maxIter: 50, maxMs: 1e9, target: 0 })), b = PT.riverSolve(Object.assign({}, spec, { maxIter: 50, maxMs: 1e9, target: 0, engine: 'js' }));
    ok(!s2.ready && /mt: not cross-origin isolated/.test(s2.error) && /st:/.test(s2.error) && a.engine === 'js' && a.expl === b.expl,
      `1 no bundle and no cross-origin isolation: status not ready ("${(s2.error || '').slice(0, 120)}"), the river solver runs in JS (engine ${a.engine}, same exploitability as a JS solve)`);
    const w = fs.readFileSync(path.join(JS, 'worker.js'), 'utf8');
    ok(/importScripts\([^)]*'wasm_solver\.js'/.test(w) && /PT\.wasmLoad\(/.test(w) && /type: 'wasm'/.test(w), '1 worker.js loads wasm_solver.js and reports the WebAssembly status ({ type: \'wasm\' })');
    PT.wasmUse(null);
    const off = PT.riverSolve(Object.assign({}, spec, { maxIter: 25, maxMs: 1e9, target: 0 }));
    PT.wasmUse(st, 'st', 1);
    const on = PT.riverSolve(Object.assign({}, spec, { maxIter: 25, maxMs: 1e9, target: 0 }));
    ok(off.engine === 'js' && on.engine === 'wasm-st', `1 wasmUse(null) unloads (engine ${off.engine}), wasmUse(module) loads (engine ${on.engine})`);
  }

  /* ========== 2. River parity, same iterations ========== */
  const RS = (want(2) || want(3) || want(6)) ? riverSpots() : [];
  const RSPEC = RS.map(s => { const G = s.G, E = PT.evaluate(G, G.hero); return PT.riverSpec(G, G.hero, 'base', sizesOf(E), false, false); });
  if (want(2)) {
    console.log('\n== 2. River parity: river_cfr.js and WebAssembly, same iterations ==');
    const rows = [];
    for (const it of [1, 8]) {
      for (let j = 0; j < RS.length; j++) {
        const s = RS[j], spec = RSPEC[j], o = { maxIter: it, maxMs: 1e9, target: 0, checkEvery: 1e9, keepBest: false };
        const J = PT.riverSolve(Object.assign({}, spec, o, { engine: 'js' })), Wn = PT.riverSolve(Object.assign({}, spec, o));
        const node = J.nodeAt(spec.tree.line), g = evGap(J.nodeValues(node), Wn.nodeValues(node));
        // the JS solve against itself with its weights nudged (two patterns): the spot's own sensitivity to rounding
        let sS = 0, sEV = 0;
        for (const seed of [1, 2]) { const Jp = PT.riverSolve(Object.assign({}, spec, o, { engine: 'js', w: nudged(spec.w, seed) })); sS = Math.max(sS, stratGap(J, Jp, decIds(J))); sEV = Math.max(sEV, evGap(J.nodeValues(node), Jp.nodeValues(node)).all / BB); }
        const r = { tag: tag(s, s.G), it, engine: Wn.engine, N: J.N, dExpl: Math.abs(J.expl - Wn.expl) / Math.max(J.expl, 1e-9), dS: stratGap(J, Wn, decIds(J)), dEV: g.all / BB, sS, sEV, msJ: J.ms, msW: Wn.ms };
        r.limS = Math.max(1e-2, 4 * sS); r.limEV = Math.max(0.02, 4 * sEV);
        rows.push(r);
        if (it === 8) console.log(`   ${r.tag} N ${r.N}: ${it} it, exploitability ${pc(J.exploitPct)} vs ${pc(Wn.exploitPct)} (rel Δ ${ex(r.dExpl)}), max |Δstrategy| ${ex(r.dS)}, max |ΔEV| ${ex(r.dEV)}bb (JS against itself nudged: ${ex(sS)}, ${ex(sEV)}bb), ${J.ms.toFixed(1)} ms JS / ${Wn.ms.toFixed(1)} ms ${Wn.engine}`);
      }
    }
    M.riverParity = { spots: RS.length, maxDExpl: maxOf(rows.map(r => r.dExpl)), maxDStrategy: maxOf(rows.map(r => r.dS)), maxDEVbb: maxOf(rows.map(r => r.dEV)) };
    ok(rows.every(r => r.engine === 'wasm-st'), `2 every solve ran in WebAssembly (${rows.length} solves)`);
    // f32 against f64: regret matching divides by a hand's positive regrets, so where those are near zero a rounding
    // difference moves its strategy far more than its values; 1e-2 (0.02bb) tells the same algorithm apart, except on a
    // spot that sits on a near-tie, where the JS solve moves as far under a one-in-a-million nudge of its own weights
    const near = rows.filter(r => r.limS > 1e-2 || r.limEV > 0.02);
    ok(rows.every(r => r.dExpl < 1e-3 && r.dS < r.limS), `2 ${RS.length} spots (6 chip EV, 3 ICM) after 1 and 8 iterations: exploitability within ${ex(M.riverParity.maxDExpl)} relative (want < 1e-3), strategies within ${ex(M.riverParity.maxDStrategy)} (want < 1e-2${near.length ? `; on ${near.map(r => r.tag + ' at ' + r.it + ' it').join(', ')}, a near-tie: < ${near.map(r => ex(r.limS)).join(', ')}, 4x the JS solve's own spread` : ''})`);
    ok(rows.every(r => r.dEV < r.limEV), `2 every hand's action values at the hero's node: max |ΔEV| ${bb(M.riverParity.maxDEVbb)} (want < 0.02bb${near.length ? `; on the near-tie spots < ${near.map(r => bb(r.limEV)).join(', ')}` : ''})`);
  }

  /* ========== 3. River convergence ========== */
  if (want(3)) {
    console.log('\n== 3. River convergence: both to 0.2% pot ==');
    const rows = [];
    for (let j = 0; j < RS.length; j++) {
      const s = RS[j], spec = RSPEC[j], o = { maxIter: 8000, maxMs: 1e9, target: 0.002 };
      const J = PT.riverSolve(Object.assign({}, spec, o, { engine: 'js' })), Wn = PT.riverSolve(Object.assign({}, spec, o));
      // the JS reference measures the WebAssembly average strategies (internal order: sorted by score)
      const I = Wn._internal, F = PT.wasmFlatTree(I.nodes), cards = [];
      for (let i = 0; i < I.N; i++) cards.push(I.ca[i], I.cb[i]);
      const w = [0, 1].map(p => Float64Array.from(I.ord, k => +spec.w[p][k] || 0));
      const ref = flatCfr(PT, { nodes: F.nodes, kids: F.kids, pay: F.pay, cards, w, board: spec.board, score: I.sc });
      const fixed = new Map(); I.nodes.forEach((nd, id) => { if (nd.type === 0) fixed.set(id, nd.avg); });
      const re = ref.exploit(fixed);
      const node = J.nodeAt(spec.tree.line), NJ = J.nodeValues(node), NW = Wn.nodeValues(node), g = evGap(NJ, NW);
      const r = { tag: tag(s, s.G), N: J.N, eJ: J.exploitPct, eW: Wn.exploitPct, re: re / spec.P0, dRe: Math.abs(re - Wn.expl) / Math.max(Wn.expl, 1e-9),
        dRange: Math.abs(rangeValue(NJ) - rangeValue(NW)) / BB, played: g.played / BB, itJ: J.iters, itW: Wn.iters, msJ: J.ms, msW: Wn.ms };
      rows.push(r);
      console.log(`   ${r.tag} N ${r.N}: JS ${r.itJ} it ${r.msJ.toFixed(0)} ms ${pc(r.eJ)} | wasm ${r.itW} it ${r.msW.toFixed(1)} ms ${pc(r.eW)}, re-measured in JS ${pc(r.re)} (rel Δ ${ex(r.dRe)}) | range value Δ ${bb(r.dRange)}, played actions max |ΔEV| ${bb(r.played)}`);
    }
    M.riverConv = { maxExplJS: maxOf(rows.map(r => r.eJ)), maxExplWasm: maxOf(rows.map(r => r.eW)), maxReMeasured: maxOf(rows.map(r => r.re)), maxDRe: maxOf(rows.map(r => r.dRe)),
      maxDRangeBB: maxOf(rows.map(r => r.dRange)), maxPlayedBB: maxOf(rows.map(r => r.played)), msWasm: rows.map(r => r.msW), speedup: median(rows.map(r => (r.msJ / r.itJ) / (r.msW / r.itW))) };
    ok(rows.every(r => r.eJ <= 0.002 && r.eW <= 0.002), `3 both reach 0.2% pot on every spot: JS max ${pc(M.riverConv.maxExplJS)}, WebAssembly max ${pc(M.riverConv.maxExplWasm)}`);
    ok(rows.every(r => r.re <= 0.002 && r.dRe < 2e-3), `3 the JS reference re-measures the WebAssembly strategies: max ${pc(M.riverConv.maxReMeasured)} pot, within ${ex(M.riverConv.maxDRe)} of the solver's own measurement`);
    ok(rows.every(r => r.dRange < 0.02), `3 range value at the hero's node, JS against WebAssembly: max |Δ| ${bb(M.riverConv.maxDRangeBB)} (want < 0.02bb)`);
    console.log(`   two different ε-equilibria: a single hand's played-action value differs by up to ${bb(M.riverConv.maxPlayedBB)} (each within its own solve's exploitability)`);
    console.log(`   time to 0.2% pot, WebAssembly single-threaded: median ${median(M.riverConv.msWasm).toFixed(1)} ms, max ${maxOf(M.riverConv.msWasm).toFixed(1)} ms, ${M.riverConv.msWasm.filter(x => x < 60).length}/${rows.length} under 60 ms; per iteration ${M.riverConv.speedup.toFixed(1)}× faster than JS (median)`);
  }

  /* ========== 4. Turn parity ========== */
  const TS = (want(4) || want(5)) ? turnSpots() : [];
  const tspec = s => { const G = s.G, E = PT.evaluate(G, G.hero); return PT.wasmTurnSpec(G, G.hero, 'base', sizesOf(E)); };
  const refOf = (sp, f32) => {
    const TG = PT.wasmTurnGame(sp), N = sp.combos.a.length, cards = [];
    for (let i = 0; i < N; i++) cards.push(sp.combos.a[i], sp.combos.b[i]);
    return flatCfr(PT, { nodes: TG.flat.nodes, kids: TG.flat.kids, pay: TG.flat.pay, cards, w: sp.w, board: sp.board, f32: !!f32 });
  };
  /* largest |Δ| between two strategy profiles over the root street's decision nodes, split as evGap by the acting
     player's reach to the node (reach: node id → that player's reach per hand) */
  const stratSplit = (ids, tree, reach, x, y) => {
    let reached = 0, unreached = 0;
    for (const id of ids) {
      const a = x(id), b = y(id), r = reach(id)[tree[id].p], N = r.length;
      for (let j = 0; j < a.length; j++) { const d = Math.abs(a[j] - b[j]); if (r[j % N] > 0) reached = Math.max(reached, d); else unreached = Math.max(unreached, d); }
    }
    return { reached, unreached };
  };
  /* the reference's nodeValues in the solver's form (conditional values, the player's own strategy) */
  const refNV = (ref, sol, id) => { const W = sol.nodeValues(id), v = ref.nodeValues(id), N = W.mass.length; return { acts: W.acts, mass: W.mass, reach: W.reach, strat: ref.average(id), vals: v.map((x, j) => (W.mass[j % N] > 0 ? x / W.mass[j % N] : NaN)) }; };
  if (want(4)) {
    console.log('\n== 4. Turn parity: exact turn→river solve and the JS reference, same iterations ==');
    /* After one iteration every hand that reaches a node has played uniformly, so its values depend on the game alone
       (both streets' trees, payoffs, the river cards dealt, card removal, the chance nodes' averaging): the two solvers
       must agree to rounding. From the second iteration regret matching takes over, and it sits on exact ties between
       actions (two lines worth the same against the opponent's current strategy), which f32 rounding breaks one way and
       f64 another. The trajectories then separate hand by hand while the aggregate stays together, as on the river (§2)
       but faster: a turn game sums over 44 river cards and deeper pots. The same solver summing in another order (the
       suit symmetry, below) separates as far, and the reference with only its regrets in f32 moves too; both are shown.
       So after 3 and 8 iterations the checks are on the exploitability; §5 compares the converged values. Hands that
       never reach a node (weight 0 in the player's range) have no strategy sums below it and play regret matching on
       their current regrets, ties included, from the first iteration: their numbers are shown, not bounded. */
    const rows = [], IT = 3, LATER = 8;
    const o = (sp, n, x) => Object.assign({}, sp, { maxIter: n, maxMs: 1e9, target: 0, checkEvery: 1e9, keepBest: false }, x || {});
    for (const seed of [52000, 52001, 52004]) {
      const s = bySeed(TS, seed); if (!s) { ok(false, `4 turn spot #${seed} not dealt`); continue; }
      const sp = tspec(s), ref = refOf(sp), ref32 = refOf(sp, true);
      // one iteration
      ref.iterate(1);
      const W1 = PT.wasmTurn(o(sp, 1)), node = W1.nodeAt(sp.tree.line), e1 = ref.exploit(), g1 = evGap(W1.nodeValues(node), refNV(ref, W1, node));
      const r = { tag: tag(s, s.G), N: W1.N, nodes: W1.nodes, sym: W1.symmetry, solved: W1.solved, dealt: W1.dealt,
        dExpl1: Math.abs(e1 - W1.expl) / Math.max(e1, 1e-9), dEV1: g1.reached / BB, dEV1u: g1.unreached / BB };
      W1.free();
      // three: the trajectories begin to separate
      const t0 = Date.now(); ref.iterate(IT - 1); const msRef = Date.now() - t0 + 0;
      ref32.iterate(IT);
      const eRef = ref.exploit(), Wn = PT.wasmTurn(o(sp, IT)), ids = decIds(Wn);
      const dS = stratSplit(ids, Wn.tree, Wn.reachAt, Wn.strategyAt, ref.average), dS32 = stratSplit(ids, Wn.tree, Wn.reachAt, ref32.average, ref.average);
      const NR = refNV(ref, Wn, node), g = evGap(Wn.nodeValues(node), NR), g32 = evGap(refNV(ref32, Wn, node), NR);
      Object.assign(r, { dExpl: Math.abs(eRef - Wn.expl) / Math.max(eRef, 1e-9), eRef: eRef / sp.P0, eW: Wn.exploitPct,
        dS: dS.reached, dSu: dS.unreached, dS32: dS32.reached, dEV: g.reached / BB, dEVu: g.unreached / BB, dEV32: g32.reached / BB });
      Wn.free();
      // eight
      ref.iterate(LATER - IT);
      const eLater = ref.exploit(), WL = PT.wasmTurn(o(sp, LATER));
      Object.assign(r, { dExplLater: Math.abs(eLater - WL.expl) / Math.max(eLater, 1e-9), eRefLater: eLater / sp.P0, eWLater: WL.exploitPct });
      WL.free();
      rows.push(r);
      console.log(`   ${r.tag} N ${r.N}, ${r.nodes} nodes, river cards solved ${r.solved}/${r.dealt} (symmetry ${r.sym}): 1 it: exploitability rel Δ ${ex(r.dExpl1)}, max |ΔEV| ${bb(r.dEV1)} (hands that never reach the node ${bb(r.dEV1u)}) | ${IT} it: exploitability ${pc(r.eRef)} vs ${pc(r.eW)} (rel Δ ${ex(r.dExpl)}) | ${LATER} it: ${pc(r.eRefLater)} vs ${pc(r.eWLater)} (rel Δ ${ex(r.dExplLater)}); JS reference ${(msRef / 1000).toFixed(1)} s for iterations 2–${IT}`);
      console.log(`      after ${IT} it, hand by hand: max |Δstrategy| ${ex(r.dS)}, max |ΔEV| ${bb(r.dEV)}; the reference with f32 regrets against itself ${ex(r.dS32)}, ${bb(r.dEV32)}; hands that never reach the node ${ex(r.dSu)}, ${bb(r.dEVu)}`);
    }
    M.turnParity = { rows, maxDEV1bb: maxOf(rows.map(r => r.dEV1)), maxDExpl1: maxOf(rows.map(r => r.dExpl1)), maxDExpl: maxOf(rows.map(r => r.dExpl)), maxDExplLater: maxOf(rows.map(r => r.dExplLater)) };
    ok(rows.length === 3 && rows.every(r => r.dEV1 < 0.02 && r.dExpl1 < 1e-4), `4 3 real turn spots (2 chip EV, 1 ICM) after 1 iteration: every hand that reaches the hero's node within ${bb(M.turnParity.maxDEV1bb)} on every action (want < 0.02bb); exploitability within ${ex(M.turnParity.maxDExpl1)} relative (want < 1e-4)`);
    ok(rows.length === 3 && rows.every(r => r.dExpl < 1e-3 && r.dExplLater < 1e-2), `4 the same after ${IT} and ${LATER} iterations: exploitability within ${ex(M.turnParity.maxDExpl)} relative (want < 1e-3) and ${ex(M.turnParity.maxDExplLater)} (want < 1e-2); hand by hand max |ΔEV| ${bb(maxOf(rows.map(r => r.dEV)))} after ${IT} (shown above, against the solvers' own rounding spread)`);
    // the suit symmetry: river cards merged into representatives, against every card solved; the same solver, so after
    // one iteration the two agree to rounding, and later they separate as the parity above does
    const s1 = bySeed(TS, 52001), sp1 = tspec(s1);
    const A1 = PT.wasmTurn(o(sp1, 1)), B1 = PT.wasmTurn(o(sp1, 1, { iso: false })), nd = A1.nodeAt(sp1.tree.line);
    const g1 = evGap(A1.nodeValues(nd), B1.nodeValues(nd)), dE1 = Math.abs(A1.expl - B1.expl) / B1.expl;
    A1.free(); B1.free();
    const A = PT.wasmTurn(o(sp1, IT)), Bn = PT.wasmTurn(o(sp1, IT, { iso: false }));
    const dS = stratSplit(decIds(A), A.tree, A.reachAt, A.strategyAt, Bn.strategyAt), g = evGap(A.nodeValues(nd), Bn.nodeValues(nd)), dE = Math.abs(A.expl - Bn.expl) / Bn.expl;
    // the solve without merging against itself with its weights nudged: how far rounding alone moves it in IT iterations
    let sE = 0; for (const seed of [1, 2]) { const Bp = PT.wasmTurn(o(Object.assign({}, sp1, { w: nudged(sp1.w, seed) }), IT, { iso: false })); sE = Math.max(sE, Math.abs(Bp.expl - Bn.expl) / Bn.expl); Bp.free(); }
    const limE = Math.max(1e-4, 4 * sE);
    ok(A.symmetry > 1 && A.solved < Bn.solved && g1.reached / BB < 1e-3 && dE1 < 1e-5 && dE < limE,
      `4 suit isomorphism on ${tag(s1, s1.G)}: ${A.solved} river cards solved instead of ${Bn.solved} (group of ${A.symmetry}), ${A.ms.toFixed(0)} ms against ${Bn.ms.toFixed(0)} ms for ${IT} iterations; after 1 iteration every hand that reaches the node within ${bb(g1.reached / BB)} (want < 0.001bb), exploitability within ${ex(dE1)} relative (want < 1e-5); after ${IT}, exploitability within ${ex(dE)} (want < ${limE > 1e-4 ? ex(limE) + ', 4x the ' + ex(sE) + ' a one-in-a-million nudge of the weights moves the unmerged solve' : '1e-4'}), hand by hand ${ex(dS.reached)} strategy, ${bb(g.reached / BB)} (summing order alone; solver-wasm/tests/native.rs compares them converged)`);
    A.free(); Bn.free();
  }

  /* ========== 5. Turn convergence and timing ========== */
  if (want(5)) {
    console.log('\n== 5. Turn convergence and timing ==');
    // convergence against the reference: a narrower chip-EV spot, a real ICM spot, and a real chip-EV spot with the
    // shipped trees
    const board = [12 * 4 + 2, 7 * 4, 5 * 4 + 1, 2 * 4 + 3], used = new Set(board), a = [], b = [];
    for (let x = 0; x < 52; x++) for (let y = x + 1; y < 52; y++) if (!used.has(x) && !used.has(y) && ((x >> 2) >= 10 || (y >> 2) >= 11 || (x >> 2) === (y >> 2))) { a.push(x); b.push(y); }
    const narrow = { combos: { a, b }, w: [a.map(() => 1), a.map((_, i) => (i % 3 ? 1 : 0.6))], P0: 1000, eff: 4000, board, tree: { bets: [0.75], raises: [], allIn: true, maxRaises: 1 }, riverTree: { bets: [0.75], raises: [], allIn: true, maxRaises: 2 } };
    const icm = bySeed(TS, 52006), cases = [['narrow chip EV (A♥ … ranges, 1 size)', narrow]];
    if (icm) cases.push([tag(icm, icm.G) + ' (short stacks)', tspec(icm)]);
    const real = bySeed(TS, 52000);
    if (real) cases.push([tag(real, real.G) + ' (shipped trees)', tspec(real)]);
    // each to 0.2% pot, checked every 25 iterations (the solver's own stopping rule, which the reference copies here)
    const TARGET = 0.002, EVERY = 25, CAP = 600, rows = [];
    for (const [lbl, sp] of cases) {
      const ref = refOf(sp), t0 = Date.now(); let eRef = Infinity;
      while (ref.t < CAP) { ref.iterate(EVERY); eRef = ref.exploit() / sp.P0; if (eRef <= TARGET) break; }
      const msRef = Date.now() - t0;
      const Wn = PT.wasmTurn(Object.assign({}, sp, { maxIter: CAP, maxMs: 1e9, target: TARGET, checkEvery: EVERY, keepBest: false }));
      const node = Wn.nodeAt((sp.tree && sp.tree.line) || []), NW = Wn.nodeValues(node), NR = refNV(ref, Wn, node), g = evGap(NW, NR);
      const r = { lbl, N: Wn.N, itRef: ref.t, itW: Wn.iters, eRef, eW: Wn.exploitPct, dRange: Math.abs(rangeValue(NW) - rangeValue(NR)) / BB, played: g.played / BB, msRef, msW: Wn.ms };
      rows.push(r);
      console.log(`   ${lbl}: N ${r.N}: JS reference ${r.itRef} it to ${pc(eRef)} in ${(msRef / 1000).toFixed(1)} s | WebAssembly ${r.itW} it to ${pc(r.eW)} in ${r.msW.toFixed(0)} ms | range value Δ ${bb(r.dRange)}, played actions max |ΔEV| ${bb(r.played)}`);
      Wn.free();
    }
    M.turnConv = rows;
    ok(rows.length === 3 && rows.every(r => r.eRef <= TARGET && r.eW <= TARGET), `5 the exact turn solve and the JS reference reach 0.2% pot: ${rows.map(r => `${pc(r.eW)} in ${r.itW} it / ${pc(r.eRef)} in ${r.itRef} it`).join(', ')}`);
    ok(rows.length === 3 && rows.every(r => r.dRange < 0.02), `5 range values at the root, WebAssembly against the reference: max |Δ| ${bb(maxOf(rows.map(r => r.dRange)))} (want < 0.02bb)`);
    // exact turn solves on real spots with the shipped trees (PT.WASM_TURN_TREES), every combo of both ranges
    const timed = [];
    for (const seed of [52006, 52004, 52000]) {
      const s = bySeed(TS, seed); if (!s) continue;
      const sp = tspec(s), Wn = PT.wasmTurn(Object.assign({}, sp, { maxIter: 2000, maxMs: 1e9, target: 0.002 }));
      timed.push({ tag: tag(s, s.G), N: Wn.N, nodes: Wn.nodes, solved: Wn.solved, it: Wn.iters, stop: Wn.stop, e: Wn.exploitPct, ms: Wn.ms, mb: Wn.memory / 1048576 });
      console.log(`   exact turn ${tag(s, s.G)}: N ${Wn.N}, ${Wn.nodes} nodes, ${Wn.solved} river cards: ${Wn.iters} it to ${pc(Wn.exploitPct)} pot in ${(Wn.ms / 1000).toFixed(2)} s single-threaded, ${(Wn.memory / 1048576).toFixed(0)} MB`);
      Wn.free();
    }
    M.turnTiming = timed;
    ok(timed.length === 3 && timed.every(r => r.stop === 'target' && r.e <= 0.002), `5 exact turn solves on 3 real spots reach 0.2% pot: ${timed.map(r => `${(r.ms / 1000).toFixed(1)} s`).join(', ')} single-threaded (pkg-mt in the browser: docs/phase5/README.md)`);
  }

  /* ========== 6. Determinism ========== */
  if (want(6)) {
    console.log('\n== 6. Determinism ==');
    const spec = RSPEC[RSPEC.length - 1], o = { maxIter: 60, maxMs: 1e9, target: 0 };
    const x = PT.riverSolve(Object.assign({}, spec, o)), y = PT.riverSolve(Object.assign({}, spec, o));
    const same = x.expl === y.expl && decIds(x).every(id => { const p = x.strategyAt(id), q = y.strategyAt(id); return p.every((v, j) => Object.is(v, q[j])); });
    ok(same, `6 the same river solve twice: identical exploitability (${x.expl}) and strategies`);
  }

  console.log(`\n${pass} passed, ${fail} failed (${lap()})`);
  if (fail) { console.log('Failed:'); for (const f of failed) console.log('  - ' + f.slice(0, 300)); }
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ pass, fail, failed, metrics: M }, null, 1));
  process.exitCode = fail ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
