/* Deep grades: the background worker's second look at heads-up turns and rivers (how close they come to exact values
   is measured in tests/t_accuracy.js, sections 4 and 5).
   Usage: node tests/t_deep.js [sections: all | comma list of 1-4]
     1 the exact turn decision (wasm_solver.js, PT.wasmTurnDecision): the memory estimate (16- and 32-bit storage, the
       suit symmetries it assumes) against the solver's own count, each lighter tree as the budget shrinks and the
       refusal when none fits, the next tree when the clock stops a solve short, the re-root from the decision, and its
       values against a direct solve of the same spot
     2 PT.evaluate with deep: a river is riverDecision at 0.01% pot, a turn is the exact solve ('Exact turn'), custom
       sizes (extra) are on the tree from the start, a custom size added later keeps the exact solve, and spots it does
       not take (flop, multiway, no WebAssembly for a turn) answer { fail }
     3 the deep worker (worker.js): 'deep' requests, a spot without a deep grade, cancels read before the next request
     4 the client (solver.js): SOLVER.deep through a second worker (worker.js?role=deep), cancel, SOLVER.cancel leaves
       deep requests alone, no Worker, a deep worker that breaks
   Solves here use loose targets where only the mechanics are checked, so the file runs in a few minutes. */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const args = process.argv.slice(2);
const SECT = args[0] && args[0] !== 'all' ? new Set(args[0].split(',')) : null;
const want = k => !SECT || SECT.has(String(k));
const ROOT = path.resolve(__dirname, '..'), PUB = path.join(ROOT, 'public'), JS = path.join(PUB, 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'wasm_solver'];
const ST = require(path.join(PUB, 'pkg-st', 'solver_wasm.js'));
ST.initSync({ module: fs.readFileSync(path.join(PUB, 'pkg-st', 'solver_wasm_bg.wasm')) });
function engine() {
  const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, URL }; ctx.globalThis = ctx; vm.createContext(ctx);
  for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
  ctx.PT.initStrategy();
  return ctx.PT;
}
const PT = engine();
PT.wasmUse(ST, 'st', 1); PT.wasmWarm();
const SP = require('./lib/spots.js')(PT);
const BB = 100, MB = 1048576;
let pass = 0, fail = 0; const failed = [];
let tOk = Date.now();
function ok(cond, msg) { const dt = ((Date.now() - tOk) / 1000).toFixed(1); tOk = Date.now(); console.log((cond ? 'PASS ' : 'FAIL ') + msg + ` (${dt} s)`); if (cond) pass++; else { fail++; failed.push(msg); } }
const T0 = Date.now(), lap = () => ((Date.now() - T0) / 1000).toFixed(1) + 's';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const finite = xs => xs.every(Number.isFinite);
const maxDiff = (a, b) => a.reduce((m, x, i) => Math.max(m, Math.abs(x - b[i])), 0);
function spreadSpots(street, n, opt, base, keep) {
  const out = [];
  for (let i = 0; out.length < n && i < n * 200; i++) {
    const seed = (base + i * 0x9E3779B1) >>> 0, G = SP.spotAt(street, seed, typeof opt === 'function' ? opt(out.length) : opt);
    if (G && keep(G)) out.push({ G, seed });
  }
  return out;
}
const chipHU = G => SP.nLive(G) === 2 && !G.prizes;
const cashOpt = k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false });
// the turn spots of tests/t_accuracy.js (#147999525, the eighth, solves in a few seconds) and a turn where the hero faces a bet
const TURNS = spreadSpots(2, 8, cashOpt, 73000, chipHU);
const CHEAP = TURNS.find(s => s.seed === 147999525) || TURNS[TURNS.length - 1];
const facing = G => G.history.some(x => x.street === 2 && x.i !== G.hero && (x.kind === 'raise' || x.kind === 'bet'));
const FACING = spreadSpots(2, 1, { format: 'cash', tableSize: 2, depth: 40, stage: 'chip', ante: false }, 74000, G => chipHU(G) && facing(G))[0];
const RIVER = spreadSpots(3, 4, cashOpt, 71000, chipHU).find(s => s.seed === 387347917) || spreadSpots(3, 1, cashOpt, 71000, chipHU)[0];
const sizesOf = (G, h) => PT.heroOptions(G, h).filter(o => o.kind === 'raise').map(o => o.to);
const LOOSE = { maxMs: 1e9, maxIter: 3000, target: 0.01 };
// a direct solve with the settings turnDecision gives its own (the stall stop included), to compare bit for bit
const DIRECT = Object.assign({ checkEvery: 25, stall: PT.WASM_PACE.stall, stallBelow: 2 * LOOSE.target }, LOOSE);

/* ---------- 1. the exact turn decision ---------- */
if (want(1)) {
  console.log('\n== 1 the exact turn decision (PT.wasmTurnDecision) ==');
  /* the memory estimate before a solve is built, against the solver's own count after 25 iterations (with keep-best's
     snapshot), for each deep tree in 16-bit and in 32-bit storage, on a rainbow turn, a two-tone one with two suits
     interchangeable and a monotone one (three suits interchangeable, 22 river orbits); and the suit symmetries the
     estimate assumes (PT.wasmTurnSymmetry) against the solver's own */
  const MONO = { seed: 3668416987, G: SP.spotAt(2, 3668416987, { format: 'mtt', stage: 'bubble', tableSize: 9 }) };
  const ratios = [], symOk = [];
  for (const { G, seed } of [CHEAP, TURNS[0], FACING, MONO]) {
    const h = G.hero, sizes = sizesOf(G, h);
    for (const tr of PT.WASM_DEEP_TREES) for (const comp of [true, false]) {
      const spec = PT.wasmTurnSpec(G, h, 'base', sizes);
      spec.tree = Object.assign({}, spec.tree, tr.turn); spec.riverTree = Object.assign({}, tr.river); spec.compressed = comp;
      const E = PT.wasmTurnBytes(spec), est = E.bytes, sy = E.symmetry;
      Object.assign(spec, { maxIter: 25, maxMs: 1e9, target: 0, checkEvery: 25 });
      const sol = PT.wasmTurn(spec); ratios.push({ seed, tree: tr.name + (comp ? '/16' : '/32'), est, mem: sol.memory, r: est / sol.memory });
      symOk.push({ seed, group: sy.group, orbits: sy.orbits, same: sy.group === sol.symmetry && sy.hands === sol.hands && sy.orbits === sol.solved });
      sol.free();
    }
  }
  /* at most 1.5x the count, or at most 16 MB over it: the estimate allows 8 MB of scratch whatever the size, which on
     the smallest solves is more than half the count (#147999525's light tree: 13 MB counted, 20 estimated) */
  ok(ratios.every(x => x.r >= 1 && (x.r <= 1.5 || x.est - x.mem <= 16 * MB)),
    `1 memory estimate: never below the solver's count, at most 1.5x it or 16 MB over (${ratios.map(x => `#${x.seed} ${x.tree} ${(x.est / MB).toFixed(0)}/${(x.mem / MB).toFixed(0)} MB`).join(', ')})`);
  const groups = [...new Set(symOk.map(x => `#${x.seed} ${x.group} (${x.orbits} river orbits)`))];
  ok(symOk.every(x => x.same) && symOk.some(x => x.group === 2) && symOk.some(x => x.group === 6),
    `1 suit symmetries: the estimate's group, hands and river orbits are the solver's on every solve (${groups.join(', ')})`);
  // each tree in turn as the memory budget shrinks below the one before; a refusal when none fits
  const { G } = CHEAP, h = G.hero, sizes = sizesOf(G, h), TR = PT.WASM_DEEP_TREES;
  const est = TR.map(tr => { const sp = PT.wasmTurnSpec(G, h, 'base', sizes); sp.tree = Object.assign({}, sp.tree, tr.turn); sp.riverTree = Object.assign({}, tr.river); sp.compressed = !!tr.compressed; return PT.wasmTurnBytes(sp).bytes; });
  const Ds = TR.map((tr, i) => PT.wasmTurnDecision(G, h, 'base', sizes, i === 0 ? { solve: LOOSE, keep: 1 } : { solve: LOOSE, keep: 1, maxBytes: (est[i - 1] + est[i]) / 2 }));
  const Dnone = PT.wasmTurnDecision(G, h, 'base', sizes, { solve: LOOSE, keep: 1, maxBytes: est[TR.length - 1] / 2 });
  const Dfull = Ds[0];
  ok(Ds.every((D, i) => !D.fail && D.sol.trees === TR[i].name) && Dnone.fail && /too big/.test(Dnone.fail) && est.every((x, i) => i === 0 || x < est[i - 1]) && TR.every(tr => tr.compressed),
    `1 trees (16-bit storage): ${TR.map((tr, i) => `${tr.name} ${i ? `under a ${((est[i - 1] + est[i]) / 2 / MB).toFixed(0)} MB budget` : `when it fits (${(est[0] / MB).toFixed(0)} MB)`}`).join(', ')}, and "${Dnone.fail}" under ${(est[TR.length - 1] / 2 / MB).toFixed(0)} MB`);
  // the bet sizes each solve reports (the grade's explanation names them) are the tree it used
  const sizesOk = (D, tr) => ['turn', 'river'].every(s => JSON.stringify(D.sol.sizes[s].bets) === JSON.stringify(tr[s].bets) && D.sol.sizes[s].allIn === !!tr[s].allIn);
  ok(Ds.every((D, i) => sizesOk(D, TR[i])) && new Set(Ds.map(D => JSON.stringify(D.sol.sizes))).size === TR.length,
    `1 sizes reported: ${Ds.map(D => `${D.sol.trees} turn [${D.sol.sizes.turn.bets}] river [${D.sol.sizes.river.bets}]`).join('; ')}`);
  // a solve the budget stops short of keep is tried once more on the next tree (here keep is out of reach on both)
  const Dfb = PT.wasmTurnDecision(G, h, 'base', sizes, { solve: Object.assign({}, LOOSE, { maxIter: 25, target: 0 }), keep: 1e-9 });
  ok(Dfb.fail && /not converged/.test(Dfb.fail) && Dfb.sol && Dfb.sol.fellBack && Dfb.sol.fellBack.from === TR[0].name && Dfb.sol.trees === TR[1].name,
    `1 fallback: a ${TR[0].name} solve stopped short of keep (${Dfb.sol && Dfb.sol.fellBack ? (100 * Dfb.sol.fellBack.exploitPct).toFixed(2) + '% pot' : '-'}) is solved again on ${Dfb.sol ? Dfb.sol.trees : '-'}, and reported ("${Dfb.fail}")`);
  // a tree's own byte cap: a deep-stacked spot whose rich tree is over it takes the next tree under the default budget
  {
    const capped = TR.find(tr => tr.maxBytes), base = PT.wasmTurnSpec(FACING.G, FACING.G.hero, 'base', sizesOf(FACING.G, FACING.G.hero));
    const pick = PT.wasmDeepTree(base, PT.DEEP_BUDGET.turn.maxBytes), sp0 = Object.assign({}, base, { tree: Object.assign({}, base.tree, capped.turn), riverTree: Object.assign({}, capped.river), compressed: !!capped.compressed });
    const own = PT.wasmTurnBytes(sp0).bytes;
    ok(!!capped && own > capped.maxBytes && !pick.fail && pick.idx === TR.indexOf(capped) + 1 && pick.bytes <= PT.DEEP_BUDGET.turn.maxBytes,
      `1 ${capped.name} tree's own cap (${(capped.maxBytes / MB).toFixed(0)} MB): #${FACING.seed} would take ${(own / MB).toFixed(0)} MB on it, so it gets ${pick.tree ? pick.tree.name : '-'} (${(pick.bytes / MB).toFixed(0)} MB)`);
  }
  /* the pace rule: under a 3-second clock the rich tree's first measured iterations say 75 more would not fit, so it
     gives up at once and the next tree is solved in the time left */
  {
    const { G: Gp, seed: sp } = TURNS[0], hp = Gp.hero, t0 = Date.now();
    const Dp = PT.wasmTurnDecision(Gp, hp, 'base', sizesOf(Gp, hp), { solve: { maxMs: 3000, maxIter: 3000, target: 0.002 }, keep: 1, resolveMs: 0 }), ms = Date.now() - t0;
    const fb = Dp.sol && Dp.sol.fellBack;
    ok(!Dp.fail && fb && fb.stop === 'too slow' && fb.from === TR[0].name && Dp.sol.trees === TR[1].name && ms < 3000 + 2000,
      `1 pace: #${sp}'s ${TR[0].name} tree gave up after ${fb ? fb.iters : '-'} iterations (${fb ? fb.stop : '-'}, ${fb ? (fb.ms / 1000).toFixed(1) : '-'} s), ${Dp.sol ? Dp.sol.trees : '-'} solved in the time left (${Dp.sol ? Dp.sol.iters : '-'} iterations); ${(ms / 1000).toFixed(1)} s in all under a 3 s clock`);
  }
  // the stall stop: a best that has not improved for `stall` iterations ends the solve, and keep-best returns it
  {
    const sp = PT.wasmTurnSpec(G, h, 'base', sizes), tr = TR[0];
    sp.tree = Object.assign({}, sp.tree, tr.turn); sp.riverTree = Object.assign({}, tr.river); sp.compressed = true;
    Object.assign(sp, { maxIter: 3000, maxMs: 1e9, target: 0, checkEvery: 25, stall: 25, stallBelow: 1 });
    const sol = PT.wasmTurn(sp);
    ok(sol.stop === 'stalled' && sol.iters - sol.bestAt >= 25 && sol.iters < 3000,
      `1 stall stop: with no improvement for 25 iterations the solve stopped at ${sol.iters} (${sol.stop}), its best from iteration ${sol.bestAt} kept (${(100 * sol.exploitPct).toFixed(3)}% pot)`);
    sol.free();
  }
  // the fields the evaluator reads, and the values against a direct solve of the same spot
  const v = Dfull.v, distinct = new Set(), fs1 = v.freq.reduce((s, x, j) => { const k = v.acts[j].kind + (v.acts[j].to || ''); if (distinct.has(k)) return s; distinct.add(k); return s + x; }, 0);
  ok(finite(v.vals) && Math.abs(fs1 - 1) < 1e-3 && v.pFold.every(x => x >= 0 && x <= 1) && v.share.every(x => x >= 0 && x <= 1) && v.eq >= 0 && v.eq <= 1 && v.oppMass > 0 && !Dfull.rerooted && !Dfull.sol.fellBack,
    `1 the decision's fields: ${v.acts.length} actions, values finite, the hand's mix sums to ${fs1.toFixed(4)}, fold rates, equity when called and equity now (${v.eq.toFixed(3)}) in [0, 1]`);
  const spec = PT.wasmTurnSpec(G, h, 'base', sizes), tr = PT.WASM_DEEP_TREES[0];
  spec.tree = Object.assign({}, spec.tree, tr.turn); spec.riverTree = Object.assign({}, tr.river); spec.compressed = !!tr.compressed; Object.assign(spec, DIRECT);
  const sol = PT.wasmTurn(spec), node = sol.nodeAt(spec.tree.line), nv = sol.nodeValues(node), direct = nv.acts.map((a, j) => nv.vals[j * sol.N + spec.heroIdx]); sol.free();
  ok(maxDiff(v.vals, direct) === 0 && Dfull.sol.iters > 0, `1 values: the same as a direct solve of the spot, bit for bit (${Dfull.sol.iters} iterations, ${(100 * Dfull.sol.exploitPct).toFixed(2)}% pot)`);
  // the re-root: forced here (the opponent's share of its range at the decision is never above 2), checked against a direct re-rooted solve
  const F = FACING.G, hf = F.hero, sf = sizesOf(F, hf);
  const Dr = PT.wasmTurnDecision(F, hf, 'base', sf, { solve: LOOSE, keep: 1, minShare: 2 });
  const rs = PT.wasmTurnSpec(F, hf, 'base', sf, true);
  rs.tree = Object.assign({}, rs.tree, tr.turn); rs.riverTree = Object.assign({}, tr.river); rs.compressed = !!tr.compressed; Object.assign(rs, DIRECT);
  const rsol = PT.wasmTurn(rs), rnv = rsol.nodeValues(0), rdirect = rnv.acts.map((a, j) => rnv.vals[j * rsol.N + rs.heroIdx]); rsol.free();
  const seats = rs.seats, trkSame = seats.every((s, j) => { const w = F.trk.base[s]; return rs.keep.every((k, i) => rs.w[j][i] === 0 || rs.w[j][i] === w[k]); });
  ok(!Dr.fail && Dr.rerooted && Dr.node === 0 && rs.tree.line.length === 0 && rs.tree.start && rs.tree.start.c.some(x => x > 0) && trkSame && maxDiff(Dr.v.vals, rdirect) === 0 && finite(Dr.v.vals),
    `1 re-root (forced, facing ${F.history.filter(x => x.street === 2).map(x => x.kind + (x.to ? ' ' + x.to / BB + 'bb' : '')).join(', ')} in #${FACING.seed}): solved from the decision (bets in [${rs.tree.start.c.map(x => x / BB).join(', ')}]bb, the tracked ranges), the same values as a direct re-rooted solve`);
  /* the same spot with the default rule: the opponent reaches the decision with under PT.WASM_RESOLVE.share of its
     range, so the decision is solved again from the whole-street solve's reach there (no clock here), and those values
     are the grade: the same as a direct solve of that game, bit for bit. With the re-solve off, the whole turn stays. */
  const D0 = PT.wasmTurnDecision(F, hf, 'base', sf, { solve: LOOSE, keep: 1, resolveMs: 0 }), share = D0.share;
  const Dn = PT.wasmTurnDecision(F, hf, 'base', sf, { solve: LOOSE, keep: 1, resolveMs: 1e9 });
  const trF = PT.WASM_DEEP_TREES.find(t => t.name === D0.sol.trees) || tr; // the tree that fits this spot
  const ws = PT.wasmTurnSpec(F, hf, 'base', sf);
  ws.tree = Object.assign({}, ws.tree, trF.turn); ws.riverTree = Object.assign({}, trF.river); ws.compressed = !!trF.compressed; Object.assign(ws, DIRECT);
  const wsol = PT.wasmTurn(ws), wnode = wsol.nodeAt(ws.tree.line), reach = wsol.reachAt(wnode), wnv = wsol.nodeValues(wnode), whole = wnv.acts.map((a, j) => wnv.vals[j * wsol.N + ws.heroIdx]); wsol.free();
  const rr = PT.wasmTurnSpec(F, hf, 'base', sf, true);
  Object.assign(rr, { keep: ws.keep.slice(), combos: { a: ws.combos.a.slice(), b: ws.combos.b.slice() }, w: [Float64Array.from(reach[0]), Float64Array.from(reach[1])], heroIdx: ws.heroIdx });
  rr.tree = Object.assign({}, rr.tree, trF.turn); rr.riverTree = Object.assign({}, trF.river); rr.compressed = !!trF.compressed; Object.assign(rr, DIRECT);
  const rrsol = PT.wasmTurn(rr), rrnv = rrsol.nodeValues(0), rrdirect = rrnv.acts.map((a, j) => rrnv.vals[j * rrsol.N + rr.heroIdx]); rrsol.free();
  ok(share > PT.REROOT_SHARE && share < PT.WASM_RESOLVE.share && !Dn.fail && !Dn.rerooted && Dn.resolved && Dn.resolved.used && Dn.node === 0 && Dn.share === share && maxDiff(Dn.v.vals, rrdirect) === 0 && finite(Dn.v.vals),
    `1 the same spot with the default rule: the opponent reaches the decision with ${(100 * share).toFixed(2)}% of its range (under ${100 * PT.WASM_RESOLVE.share}%), so it is solved again from the deep solve's reach there (${D0.sol.trees} tree, ${Dn.resolved ? `${Dn.resolved.nodes} nodes, ${Dn.resolved.iters} iterations, ${(100 * Dn.resolved.exploitPct).toFixed(2)}% of its pot, ${Dn.resolved.used ? 'used' : 'not used'}` : 'not run'}), the same values as a direct solve of that game`);
  ok(!D0.fail && !D0.rerooted && !D0.resolved && D0.node === wnode && maxDiff(D0.v.vals, whole) === 0, `1 with the re-solve off (resolveMs 0): the whole-street values, as a direct solve [${lap()}]`);
  /* a solve saved and put back (PT.wasmTurnRestore, which tests/t_accuracy.js's reference cache uses), through
     tests/lib/refcache.js's encoding and a file: figures, tree, every decision's strategy and reach, and the values at
     the saved node, bit for bit; values at a node not saved are refused rather than made up */
  {
    const RC = require('./lib/refcache.js');
    const sv = PT.wasmTurn(ws), node = sv.nodeAt(ws.tree.line), saved = sv.save([0, node]);
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'refcache-')), key = { a: 1, w: ws.w[0], line: ws.tree.line };
    RC.RefCache(dir).memo('turn', key, () => saved, { build: 'test' });
    let computed = false;
    const got = RC.RefCache(dir).memo('turn', key, () => { computed = true; return null; }, { build: 'test' });
    const rsl = PT.wasmTurnRestore(ws, got.value), same = (x, y) => !!x && !!y && x.length === y.length && x.every((v, i) => Object.is(v, y[i]));
    const decs = sv.tree.map((nd, id) => id).filter(id => sv.tree[id].type === 0);
    let okAll = got.cached && !computed && rsl.restored && JSON.stringify(rsl.tree) === JSON.stringify(sv.tree) && ['iters', 'expl', 'exploitPct', 'N', 'nodes', 'decisions', 'memory'].every(k => rsl[k] === sv[k]);
    for (const id of decs) { const a = rsl.reachAt(id), b = sv.reachAt(id); okAll = okAll && same(rsl.strategyAt(id), sv.strategyAt(id)) && same(a[0], b[0]) && same(a[1], b[1]); }
    const lv = sv.nodeValues(node), rv = rsl.nodeValues(node);
    okAll = okAll && same(lv.vals, rv.vals) && same(lv.mass, rv.mass) && same(lv.strat, rv.strat) && same(lv.reach, rv.reach);
    const other = decs.find(id => id !== 0 && id !== node);
    let refused = other == null; if (other != null) try { rsl.nodeValues(other); } catch (e) { refused = /without node/.test(e.message); }
    let fnRefused = false; try { RC.hashOf({ f: () => 1 }); } catch (e) { fnRefused = true; }
    const nudged = Object.assign({}, key, { w: Float64Array.from(key.w, (x, i) => (i === 0 ? x + 1e-9 : x)) });
    sv.free(); fs.rmSync(dir, { recursive: true, force: true });
    ok(okAll && refused && fnRefused && RC.hashOf(nudged) !== RC.hashOf(key) && RC.hashOf({ line: key.line, w: key.w, a: 1 }) === RC.hashOf(key),
      `1 a turn solve saved, filed and restored (the accuracy harness's reference cache): figures, tree, strategy and reach at all ${decs.length} decisions, the values at the saved node, bit for bit; an unsaved node's values refused; one weight moved by 1e-9 changes the key, key order does not`);
  }
}

/* ---------- 2. PT.evaluate with deep ---------- */
if (want(2)) {
  console.log('\n== 2 PT.evaluate with deep ==');
  // river: riverDecision at the deep budget
  const R = RIVER.G, hr = R.hero, Er = PT.evaluate(R, hr, { deep: true, budget: { maxMs: 1e9, lockMs: 1e9 } });
  const Dref = PT.riverDecision(R, hr, 'base', sizesOf(R, hr), { solve: { maxMs: 1e9, maxIter: PT.DEEP_BUDGET.river.maxIter, target: PT.DEEP_BUDGET.river.target } });
  const at = Er.opts.map(o => o.kind === 'raise' ? Dref.v.acts.findIndex(a => (a.kind === 'bet' || a.kind === 'raise') && a.to === Math.round(Math.min(o.to, Dref.spec.eff))) : Dref.v.acts.findIndex(a => a.kind === o.kind));
  const bb = Dref.toBB(Dref.v.vals), refR = at.map((j, i) => Er.opts[i].kind === 'fold' ? 0 : bb[j]);
  ok(Er.method === 'River CFR' && Er.deep === true && Er.expl <= PT.DEEP_BUDGET.river.target && maxDiff(Er.res.base.map(r => r.ev), refR) < 1e-9 && Er.budget.target === PT.DEEP_BUDGET.river.target,
    `2 river #${RIVER.seed}: River CFR to ${(100 * Er.expl).toFixed(4)}% pot (target ${100 * PT.DEEP_BUDGET.river.target}%), the same EVs as riverDecision at that target`);
  // turn: the exact solve
  const T = CHEAP.G, ht = T.hero, Et = PT.evaluate(T, ht, { deep: true, budget: LOOSE });
  ok(Et.method === 'Exact turn' && Et.deep === true && Et.cfr.trees === PT.WASM_DEEP_TREES[0].name && !!Et.cfr.sizes && Et.cfr.sizes.turn.bets.length === PT.WASM_DEEP_TREES[0].turn.bets.length && Et.res.base.length === Et.opts.length && finite(Et.res.base.map(r => r.ev)) && Et.cfr.engine === 'wasm-st' && PT.SOLVED_METHODS['Exact turn'],
    `2 turn #${CHEAP.seed}: method Exact turn (${Et.cfr.trees} trees, ${Et.cfr.nodes} nodes, ${Et.cfr.iters} iterations, ${(100 * Et.expl).toFixed(2)}% pot), a row for each of ${Et.opts.length} options`);
  // extra sizes are on the tree from the start; a size added later re-solves on the exact tree
  const L = PT.legal(T, ht), xs = Math.round((L.minTo + 2 * (L.maxTo - L.minTo) / 3) / 10) * 10;
  const Ex = PT.evaluate(T, ht, { deep: true, budget: LOOSE, extra: [xs] }), ox = Ex.opts.find(o => o.custom && o.to === xs);
  ok(!!ox && Ex.method === 'Exact turn' && Number.isFinite(Ex.res.base[Ex.opts.indexOf(ox)].ev) && Ex.opts.length === Et.opts.length + 1, `2 extra size ${ox && ox.label}: a custom option on the exact tree from the start (${Ex.opts.length} options)`);
  const xs2 = Math.round((L.minTo + (L.maxTo - L.minTo) / 3) / 10) * 10, o2 = PT.evalCustom(T, ht, Et, xs2);
  ok(Et.method === 'Exact turn' && Et.opts.includes(o2) && Number.isFinite(Et.res.base[Et.opts.indexOf(o2)].ev), `2 a size added afterwards (${o2.label}) re-solves on the exact tree: still Exact turn`);
  /* the rare-line re-solve through PT.evaluate: #3189714203 (docs/accuracy, section 5), JcTc facing a 12.3bb bet that
     1.4% of the opponent's range makes. The whole-street deep solve calls (+0.09bb); the exact reference folds (calling
     loses 0.22bb), and so does the re-solve from the deep solve's reach. No clock, as the accuracy run. */
  {
    const G5 = SP.spotAt(2, 3189714203, { format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false }), h5 = G5.hero;
    G5.players[h5].hand = [PT.parseCard('Jc'), PT.parseCard('Tc')];
    const E1 = PT.evaluate(G5, h5, { deep: true, budget: { maxMs: 1e9, resolveMs: 1e9 } }), E0 = PT.evaluate(G5, h5, { deep: true, budget: { maxMs: 1e9, resolveMs: 0 } });
    const bestOf = E => E.opts[E.res.base.reduce((b, r, i, a) => r.ev > a[b].ev ? i : b, 0)].kind;
    const callEV = E => E.res.base[E.opts.findIndex(o => o.kind === 'call')].ev;
    ok(E1.method === 'Exact turn' && E0.method === 'Exact turn' && E1.cfr.resolved && E1.cfr.resolved.used && !E0.cfr.resolved && bestOf(E0) === 'call' && bestOf(E1) === 'fold',
      `2 rare line #3189714203 (JcTc facing 12.3bb, the deep solve's line share ${(100 * E1.cfr.lineShare).toFixed(2)}%): the whole-street deep grade calls (${callEV(E0).toFixed(2)}bb), the re-solve from its reach folds (call ${callEV(E1).toFixed(2)}bb${E1.cfr.resolved ? `; ${E1.cfr.resolved.nodes} nodes, ${(E1.cfr.resolved.ms / 1000).toFixed(1)} s` : ''}), as the exact reference does`);
  }
  // spots without a deep grade
  const flop = spreadSpots(1, 1, cashOpt, 75000, chipHU)[0];
  // a multiway turn (tests/lib/spots.js keeps heads-up streets only): the hero calls or checks to the turn against calling stations
  const multi = (() => {
    for (let i = 0; i < 400; i++) {
      // a hand of a 6-handed cash session (practice spots are scripted heads-up)
      PT.seed((76000 + i * 0x9E3779B1) >>> 0);
      const G = PT.runSetupHand(PT.createRun({ kind: 'cash', size: 6, depth: 100, hands: 50, opp: 'mix' }));
      for (let g = 0; !G.over && g < 400; g++) {
        if (G.toAct === G.hero && G.phase !== 'script') { if (G.street === 2) break; const L = PT.legal(G, G.hero); PT.act(G, G.hero, L.toCall ? 'call' : 'check', 0); continue; }
        if (!SP.botStep(G)) break;
      }
      if (!G.over && G.toAct === G.hero && G.street === 2 && SP.nLive(G) > 2) return { G };
    }
    return null;
  })();
  const Ef = PT.evaluate(flop.G, flop.G.hero, { deep: true }), Em = multi ? PT.evaluate(multi.G, multi.G.hero, { deep: true }) : null;
  PT.wasmUse(null);
  const En = PT.evaluate(T, ht, { deep: true, budget: LOOSE });
  PT.wasmUse(ST, 'st', 1);
  ok(Ef.fail && !Ef.opts && !!Em && Em.fail && !Em.opts && En.fail && /WebAssembly/.test(En.fail), `2 no deep grade: flop "${Ef.fail}", ${multi ? SP.nLive(multi.G) + '-way turn "' + Em.fail + '"' : 'NO MULTIWAY TURN SPOT FOUND'}, turn without WebAssembly "${En.fail}" [${lap()}]`);
}

/* ---------- 3. the deep worker ---------- */
function workerCtx(onOut, wasm) {
  const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, URL };
  ctx.globalThis = ctx; ctx.self = ctx;
  ctx.postMessage = m => { const c = structuredClone(m); setTimeout(() => onOut(c), 0); };
  ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f }); };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(JS, 'worker.js'), 'utf8'), ctx, { filename: 'worker.js' });
  if (wasm) { ctx.__st = ST; vm.runInContext('PT.wasmUse(__st, "st", 1)', ctx); }
  return ctx;
}
async function section3() {
  console.log('\n== 3 the deep worker (worker.js) ==');
  const out = [], W = workerCtx(m => out.push(m), true);
  await sleep(5); out.length = 0;
  const waitFor = async id => { while (!out.some(m => m.id === id)) await sleep(2); return out.find(m => m.id === id); };
  const R = RIVER.G, T = CHEAP.G, flop = spreadSpots(1, 1, cashOpt, 75000, chipHU)[0].G;
  W.onmessage({ data: { type: 'deep', id: 1, G: structuredClone(R), h: R.hero } });
  const m1 = await waitFor(1);
  ok(m1.type === 'result' && m1.E && m1.E.method === 'River CFR' && m1.E.deep && !('ctx' in m1.E) && m1.ms > 0, `3 deep river: answered with the evaluation, no closures (${m1.ms.toFixed(0)} ms)`);
  W.onmessage({ data: { type: 'deep', id: 2, G: structuredClone(flop), h: flop.hero } });
  const m2 = await waitFor(2);
  ok(m2.type === 'result' && m2.E === null && /flop|turns and rivers/.test(m2.fail), `3 a flop: { E: null, fail: "${m2.fail}" }`);
  // three in one go: the cancel for the third is read before it runs, though it arrived after the first started
  W.onmessage({ data: { type: 'deep', id: 3, G: structuredClone(T), h: T.hero, extra: [] } });
  W.onmessage({ data: { type: 'deep', id: 4, G: structuredClone(R), h: R.hero } });
  W.onmessage({ data: { type: 'cancel', ids: [4] } });
  const m3 = await waitFor(3), m4 = await waitFor(4);
  ok(m3.type === 'result' && m3.E && m3.E.method === 'Exact turn' && m4.type === 'dropped' && out.indexOf(m3) < out.indexOf(m4), `3 deep turn answered Exact turn (${(m3.ms / 1000).toFixed(1)} s); the request cancelled behind it was dropped, not run`);
  // a deep request does not hold up the next task: requests queued behind it each get their own
  W.onmessage({ data: { type: 'deep', id: 5, G: structuredClone(R), h: R.hero } });
  W.onmessage({ data: { type: 'deep', id: 6, G: structuredClone(R), h: R.hero } });
  const m5 = await waitFor(5), m6 = await waitFor(6);
  ok(m5.E && m6.E && JSON.stringify(m5.E.res) === JSON.stringify(m6.E.res), '3 two deep requests in a row: both answered, identically');
}

/* ---------- 4. the client ---------- */
class FakeWorker {
  constructor(url) {
    FakeWorker.made.push(url); FakeWorker.instances.push(this);
    this.url = url; this.dead = false;
    this.ctx = workerCtx(m => { if (!this.dead && this.onmessage) this.onmessage({ data: m }); }, FakeWorker.wasm);
  }
  postMessage(m) { if (this.dead) return; const c = structuredClone(m); setTimeout(() => { if (!this.dead) this.ctx.onmessage({ data: c }); }, 0); }
  terminate() { this.dead = true; }
}
FakeWorker.made = []; FakeWorker.instances = []; FakeWorker.wasm = false;
async function section4() {
  require(path.join(JS, 'solver.js'));
  const mk = globalThis.SOLVER_make, R = RIVER.G, T = CHEAP.G;
  const SV = mk({ PT, Worker: FakeWorker });
  await SV.evaluate(R, R.hero, { budget: { maxMs: 1e9, maxIter: 50 } });
  ok(SV.mode === 'worker' && SV.deepOK() && FakeWorker.made.length === 1 && SV.status().deep.mode === 'off', '4 the deep worker is not started before the first deep request');
  const r1 = await SV.deep(R, R.hero);
  ok(FakeWorker.made.length === 2 && /[?&]role=deep\b/.test(FakeWorker.made[1]) && r1.E && r1.E.method === 'River CFR' && r1.E.where === 'worker' && r1.fail === null && SV.status().deep.mode === 'ready',
    `4 SOLVER.deep: a second worker (${FakeWorker.made[1]}) answers with the deep evaluation (River CFR, ${r1.ms.toFixed(0)} ms)`);
  const r2 = await SV.deep(T, T.hero);
  ok(r2.E === null && /WebAssembly/.test(r2.fail), `4 a turn in a deep worker without WebAssembly: { E: null, fail: "${r2.fail}" }`);
  // cancel: the promise settles with a StaleError
  const p3 = SV.deep(R, R.hero); p3.cancel();
  let e3 = null; try { await p3; } catch (e) { e3 = e; }
  ok(e3 && e3.name === 'StaleError' && SV.status().deep.pending === 0, '4 cancel(): a StaleError, nothing left pending');
  // SOLVER.cancel (new hand, tab switch) leaves deep requests alone
  const p4 = SV.deep(R, R.hero); SV.cancel();
  const r4 = await p4;
  ok(r4.E && r4.E.method === 'River CFR', '4 SOLVER.cancel() does not cancel a deep request');
  // a deep worker that breaks: its pending request rejects, deep grades stop, the engine worker carries on
  const p5 = SV.deep(R, R.hero), dw = [...FakeWorker.made].length;
  // the client's deep worker is the second FakeWorker made; reach it through its onerror
  const workers = FakeWorker.instances, deepW = workers[1];
  deepW.onerror({ message: 'test crash', preventDefault() {} });
  let e5 = null; try { await p5; } catch (e) { e5 = e; }
  const Eq = await SV.evaluate(R, R.hero, { budget: { maxMs: 1e9, maxIter: 50 } });
  ok(e5 && /test crash/.test(e5.message) && !SV.deepOK() && SV.status().deep.mode === 'broken' && Eq.where === 'worker' && dw === 2, '4 the deep worker crashes: its request rejects, deepOK() is false, the engine worker still answers');
  let e6 = null; try { await SV.deep(R, R.hero); } catch (e) { e6 = e; }
  ok(e6 && /test crash/.test(e6.message), '4 after that, SOLVER.deep rejects at once');
  const SN = mk({ PT, Worker: null });
  let e7 = null; try { await SN.deep(R, R.hero); } catch (e) { e7 = e; }
  ok(SN.mode === 'main' && !SN.deepOK() && e7, '4 without Workers: deepOK() is false and SOLVER.deep rejects (no deep grades on the page\'s thread)');
}

(async () => {
  if (want(3)) await section3();
  if (want(4)) { console.log('\n== 4 the client (solver.js) =='); await section4(); }
  console.log(`\n${pass} passed, ${fail} failed (${lap()})`);
  if (failed.length) { console.log('Failures:'); for (const f of failed) console.log('  - ' + f); }
  process.exitCode = fail ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
