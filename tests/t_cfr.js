/* Phase-3 verification: the CFR solvers (river_cfr.js, pushfold_cfr.js) and the preflop table (preflop_data.js).
   Usage: node tests/t_cfr.js [sections: all | comma list of 1-7] [--json out.json] [--strict]
   Every check prints the numbers behind it, then PASS or FAIL. Exit code 1 if anything fails. A spec target the owner
   accepted as not fully met prints KNOWN with its numbers and is listed at the end; --strict counts it as a failure.
   Sections:
     1 Clairvoyance toy game against its analytic Nash: value bets 100%, bluffs B/(P+B) of the value bets, calls P/(P+B)
     2 real NLHE rivers, chip EV (heads-up) and ICM (4-handed bubble): exploitability against time, no NaN, fold = 0,
       equal values for the actions a hand mixes; the time to 0.2% pot in WebAssembly (public/pkg-st, one thread: Node
       has no shared-memory threads for it) against the spec's 60 ms, and in JS for comparison
     3 stops on powers of 4 (where the average restarts) and on the clock: valid, normalised strategies
     4 evaluate(): heads-up rivers solved, the grade's mix line, custom sizes re-solved, 3-way rivers on the lookahead
     5 nodelocking a calling station: the hero drops pure bluffs and value-bets thinner
     6 push/fold: 10bb heads-up bounds, speed, ICM tightening, the policy behind bots, range reads and the grade
     7 preflop table: encoding, lookup and interpolation, the shipped baseline against fresh solves, fallback, import */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm'), os = require('os');
const args = process.argv.slice(2), jsonAt = args.indexOf('--json'), jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
const STRICT = args.includes('--strict'); if (STRICT) args.splice(args.indexOf('--strict'), 1);
const SECT = args[0] && args[0] !== 'all' ? new Set(args[0].split(',')) : null;
const want = k => !SECT || SECT.has(String(k));
const ROOT = path.resolve(__dirname, '..'), JS = path.join(ROOT, 'public', 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'wasm_solver'];
/* the engine in its own context; over: { module: file } loads a different copy of a module (an imported table) */
function engine(over) {
  const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout }; ctx.globalThis = ctx; vm.createContext(ctx);
  for (const f of MODS) vm.runInContext(fs.readFileSync((over && over[f]) || path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
  ctx.PT.initStrategy();
  return ctx.PT;
}
const PT = engine();
const BB = 100, C = s => PT.parseCards(s), pc = x => (100 * x).toFixed(1) + '%', pc2 = x => (100 * x).toFixed(2) + '%', f2 = x => (x >= 0 ? '+' : '') + x.toFixed(2);
let pass = 0, fail = 0; const failed = [], known = [], M = {};
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
/* A spec target the owner accepted as not fully met: printed as KNOWN with its numbers and listed in the summary, not
   counted as a failure (why: the decision). --strict counts it as one. */
function knownGap(cond, msg, why) {
  if (cond || STRICT) return ok(cond, msg);
  console.log('KNOWN ' + msg + ` [${why}]`); known.push(msg + ` [${why}]`);
}
const T0 = Date.now(), lap = () => ((Date.now() - T0) / 1000).toFixed(1) + 's';
const quant = (xs, q) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };
const median = xs => quant(xs, 0.5);

/* ---------- spots ---------- */
function botStep(G) {
  const a = PT.stepAction(G); if (!a) return false;
  const L = PT.legal(G, a.i); let k = a.kind;
  if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
  PT.act(G, a.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0);
  return true;
}
/* A random hand where the hero calls or checks every street; returns it at the hero's first river decision */
function riverSpot(seed, o) {
  PT.seed(seed);
  const G = PT.setupSpot(Object.assign({ mode: 'random', villainType: 'mix' }, o));
  let g = 0;
  while (!G.over && g++ < 400) {
    if (G.toAct === G.hero && G.phase !== 'script') {
      if (G.street === 3) break;
      const L = PT.legal(G, G.hero); PT.act(G, G.hero, L.toCall ? 'call' : 'check', 0); continue;
    }
    if (!botStep(G)) { if (G.toAct === G.hero && G.phase !== 'script') continue; break; }
  }
  return !G.over && G.toAct === G.hero && G.street === 3 && G.riverStart ? G : null;
}
const nLive = G => G.players.filter(p => !p.folded).length;
function spots(n, opt, seed0, keep) {
  const out = [];
  for (let i = 0; out.length < n && i < n * 80; i++) { const G = riverSpot(seed0 + i, typeof opt === 'function' ? opt(out.length) : opt); if (G && keep(G)) out.push({ G, seed: seed0 + i }); }
  return out;
}
let CHIP = null, ICM = null;
const chipSpots = () => CHIP || (CHIP = spots(12, k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false }), 31000, G => nLive(G) === 2));
const icmSpots = () => ICM || (ICM = spots(8, { format: 'mtt', stage: 'bubble', tableSize: 9 }, 47000, G => nLive(G) === 2 && G.n === 4 && !!G.prizes));
const sizesOf = E => E.opts.filter(o => o.kind === 'raise').map(o => o.to);
const tag = (s, G) => `#${s.seed} ${G.n}-handed ${G.cfg.format}${G.prizes ? ' ICM' : ''}`;

/* ========== 1. Clairvoyance ========== */
/* OOP holds the nuts (value) or air; IP holds bluff-catchers that beat air and lose to value. One bet size B into P.
   Nash: OOP bets every value hand and bluffs B/(P+B) as many air hands as value hands; IP calls P/(P+B) of the time. */
function clair(P, B, nV, nA, nC) {
  const a = [], b = [], score = [], w0 = [], w1 = []; let card = 0;
  const add = (s, x0, x1) => { a.push(card++); b.push(card++); score.push(s); w0.push(x0); w1.push(x1); };
  for (let i = 0; i < nV; i++) add(3, 1, 0);
  for (let i = 0; i < nA; i++) add(1, 1, 0);
  for (let i = 0; i < nC; i++) add(2, 0, 1);
  const sol = PT.riverSolve({ combos: { a, b, score }, w: [w0, w1], P0: P, eff: B, tree: { bets: [], raises: [], allIn: true, maxRaises: 1 }, maxIter: 50000, maxMs: 1e9, target: 0.00002 });
  const root = sol.valuesAt(0, 0), air = sol.valuesAt(0, nV), bi = root.acts.findIndex(x => x.kind === 'bet' || x.kind === 'raise');
  const vBet = root.freq[bi], aBet = air.freq[bi];
  const facing = sol.nodeAt([root.acts[bi]]), cv = sol.valuesAt(facing, nV + nA), ci = cv.acts.findIndex(x => x.kind === 'call');
  return { sol, vBet, ratio: aBet * nA / (vBet * nV), call: cv.freq[ci], wantRatio: B / (P + B), wantCall: P / (P + B),
    // the bluffs are indifferent between betting and checking; the catcher between calling and folding
    airGap: Math.abs(air.vals[bi] - air.vals[0]) / P, catchGap: Math.abs(cv.vals[ci] - cv.vals[0]) / P };
}
if (want(1)) {
  console.log('\n== 1. Clairvoyance toy game ==');
  for (const [P, B, lbl] of [[100, 100, 'pot-size bet'], [100, 200, '2x pot'], [100, 50, 'half pot'], [100, 33, 'third pot']]) {
    const r = clair(P, B, 3, 7, 5);
    ok(r.vBet > 0.995 && Math.abs(r.ratio - r.wantRatio) < 0.01 && Math.abs(r.call - r.wantCall) < 0.01 && r.sol.exploitPct < 0.0005,
      `1 ${lbl}: value bets ${pc(r.vBet)} (want 100%), bluffs per value bet ${r.ratio.toFixed(4)} (want B/(P+B) = ${r.wantRatio.toFixed(4)}), calls ${r.call.toFixed(4)} (want P/(P+B) = ${r.wantCall.toFixed(4)}), exploitability ${(100 * r.sol.exploitPct).toFixed(4)}% pot (want < 0.05%), ${r.sol.iters} iterations, ${r.sol.ms.toFixed(1)} ms`);
    ok(r.airGap < 0.002 && r.catchGap < 0.002, `1 ${lbl}: indifference: air bet vs check differ by ${(100 * r.airGap).toFixed(3)}% pot, catcher call vs fold by ${(100 * r.catchGap).toFixed(3)}% pot (want < 0.2%)`);
    M['1.' + B] = { vBet: r.vBet, ratio: r.ratio, call: r.call, expl: r.sol.exploitPct, iters: r.sol.iters };
  }
}

/* ========== 2. real NLHE rivers ========== */
const DEEP = { maxMs: 20000, maxIter: 8000, target: 0.002 };
/* The WebAssembly solver, single-threaded (public/pkg-st); every other check here runs the JS solvers (no module is
   in use outside wasmDeep). false if the bundle does not load. */
let WST = null;
function wasmSt() {
  if (WST !== null) return WST;
  try {
    const st = require(path.join(ROOT, 'public', 'pkg-st', 'solver_wasm.js'));
    st.initSync({ module: fs.readFileSync(path.join(ROOT, 'public', 'pkg-st', 'solver_wasm_bg.wasm')) });
    PT.wasmUse(st, 'st', 1); PT.wasmWarm(); PT.wasmUse(null);
    WST = st;
  } catch (e) { console.log('   pkg-st did not load: ' + (e && e.message || e)); WST = false; }
  return WST;
}
/* the deep solve of a decision in WebAssembly */
function wasmDeep(G, h, sizes) {
  const st = wasmSt(); if (!st) return null;
  PT.wasmUse(st, 'st', 1);
  try { return PT.riverDecision(G, h, 'base', sizes, { solve: DEEP }); } finally { PT.wasmUse(null); }
}
function rowsOk(E) {
  const bad = [];
  for (const a of E.asms) {
    const rows = E.res[a];
    if (rows.length !== E.opts.length) bad.push(`${a}: ${rows.length} rows for ${E.opts.length} options`);
    if (rows.some(r => !Number.isFinite(r.ev) || !Number.isFinite(r.raw) || !Number.isFinite(r.freq))) bad.push(a + ': NaN');
    const fs2 = rows.reduce((s, r) => s + r.freq, 0); if (Math.abs(fs2 - 1) > 1e-6) bad.push(`${a}: frequencies sum to ${fs2.toFixed(6)}`);
    rows.forEach((r, j) => { if (E.opts[j].kind === 'fold' && (r.ev !== 0 || Math.abs(r.raw) > 1e-6)) bad.push(`${a}: fold ${r.ev} (raw ${r.raw})`); });
  }
  return bad;
}
function riverChecks(label, list) {
  const prodExpl = [], prodMs = [], toTarget = [], iters = [], fails = [], indiff = [], wT = [], wIt = [], wEng = [];
  let foldZero = 0, n = 0;
  for (const s of list) {
    const G = s.G, h = G.hero;
    const t0 = performance.now(), E = PT.evaluate(G, h), msE = performance.now() - t0;
    if (E.method !== 'River CFR') { fails.push(`${tag(s, G)}: ${E.method}`); continue; }
    n++;
    const bad = rowsOk(E); if (bad.length) fails.push(`${tag(s, G)}: ${bad.join('; ')}`);
    if (!bad.some(x => /fold/.test(x))) foldZero++;
    prodExpl.push(E.expl); prodMs.push(msE);
    // the same decision solved until it reaches 0.2% of the pot
    const D = PT.riverDecision(G, h, 'base', sizesOf(E), { solve: DEEP });
    const sol = D.sol;
    toTarget.push(sol.stop === 'target' ? sol.ms : Infinity); iters.push(sol.iters);
    const fi = D.v.acts.findIndex(a => a.kind === 'fold');
    if (fi >= 0) { const fbb = D.toBB([D.v.vals[fi]])[0]; if (!(Math.abs(fbb) < 1e-6)) fails.push(`${tag(s, G)}: deep fold ${fbb}bb`); }
    /* Best-response consistency at the hero's node: switching every hand there to its best action gains no more than
       the player's whole best response, which the exploitability bounds: Σ reach · mass · (best − played) ≤ 2 · sumPairs ·
       expl. The average gap per hand is shown too, and the hero's own combo's (a rare combo in the hero's range converges
       slowest, so its own gap can be large while the range as a whole is solved) */
    const NV = sol.nodeValues(D.node), kA = NV.acts.length, N0 = NV.mass.length;
    let gain = 0, mass = 0;
    for (let i = 0; i < N0; i++) {
      const w = NV.reach[i] * NV.mass[i]; if (!(w > 0)) continue;
      let best = -Infinity, played = 0; for (let a = 0; a < kA; a++) { const v = NV.vals[a * N0 + i]; if (v > best) best = v; played += NV.strat[a * N0 + i] * v; }
      gain += w * (best - played); mass += w;
    }
    const bound = 2 * sol.sumPairs * sol.exploitPct * D.spec.P0, avgGap = mass > 0 ? gain / mass / D.spec.P0 : 0;
    const mx = Math.max(...D.v.vals), own = Math.max(0, ...D.v.vals.map((x, a) => D.v.freq[a] >= 0.05 ? (mx - x) / D.spec.P0 : 0));
    // the hero's own values agree between valuesAt and nodeValues
    const hk = D.spec.heroIdx, agree = D.v.vals.every((x, a) => Math.abs(x - NV.vals[a * N0 + hk]) <= 1e-9 * Math.max(1, Math.abs(x)));
    indiff.push({ ok: Number.isFinite(gain) && gain <= bound * (1 + 1e-9) + 1e-9 && agree, ratio: bound > 0 ? gain / bound : 0, avgGap, own, agree });
    const gap = own;
    const Dw = wasmDeep(G, h, sizesOf(E)), ws = Dw && Dw.sol;
    if (ws) { wT.push(ws.stop === 'target' ? ws.ms : Infinity); wIt.push(ws.iters); wEng.push(ws.engine); }
    console.log(`   ${tag(s, G)} N ${sol.N} nodes ${sol.nodes}${D.rerooted ? ' (rerooted)' : ''}: budget run ${E.cfr.iters} it ${msE.toFixed(0)} ms ${pc2(E.expl)} pot | to 0.2%: ${sol.iters} it ${sol.ms.toFixed(0)} ms (${sol.stop}, ${pc2(sol.exploitPct)})${ws ? `, WebAssembly ${ws.iters} it ${ws.ms.toFixed(1)} ms (${ws.stop}, ${pc2(ws.exploitPct)})` : ''} | node gain ${(100 * indiff[indiff.length - 1].ratio).toFixed(0)}% of the bound, average gap ${pc2(indiff[indiff.length - 1].avgGap)} pot, own combo ${pc2(gap)} | ${E.opts.map((o, j) => `${o.label} ${f2(E.res.base[j].ev)}@${Math.round(100 * E.res.base[j].freq)}%`).join(' ')}`);
  }
  const hit = toTarget.filter(x => x < 60).length, hitW = wT.filter(x => x < 60).length;
  ok(n === list.length && !fails.length, `2 ${label}: ${n}/${list.length} heads-up rivers solved by the river solver; no NaN, frequencies sum to 1, fold = 0.00bb in ${foldZero}/${n}${fails.length ? ' | ' + fails.slice(0, 4).join(' | ') : ''}`);
  // The owner deferred the spec target to the WebAssembly solver after Phase 3 (the JS solver keeps its 120 ms budget),
  // and after Phase 5 accepted that the deepest heads-up chip-EV rivers miss it (79–158 ms single-threaded; see
  // docs/phase5/README.md): a known item. Checked here single-threaded, as Node runs it. The solves themselves must
  // still run in WebAssembly and reach 0.2% pot within 250 ms, so the known item cannot quietly get worse.
  ok(wT.length === n && wEng.every(e => e === 'wasm-st') && wT.every(x => x < 250), `2 ${label}: every deep solve ran in WebAssembly (${wEng.length}/${n}) and reached 0.2% pot within 250 ms (max ${Math.max(...wT).toFixed(1)} ms)`);
  knownGap(wT.length === n && wT.every(x => x < 60), `2 ${label}: spec target <0.2% pot in <60 ms, WebAssembly single-threaded: ${hitW}/${wT.length} spots; time to 0.2% median ${median(wT).toFixed(1)} ms, p95 ${quant(wT, 0.95).toFixed(1)} ms, max ${Math.max(...wT).toFixed(1)} ms; iterations median ${median(wIt)}`, 'accepted by the owner after Phase 5: the deepest heads-up chip-EV rivers take longer');
  console.log(`   ${label}, the same in JS (river_cfr.js): ${hit}/${toTarget.length} spots under 60 ms; time to 0.2% median ${median(toTarget).toFixed(0)} ms, p95 ${quant(toTarget, 0.95).toFixed(0)} ms, max ${Math.max(...toTarget).toFixed(0)} ms; iterations median ${median(iters)}`);
  ok(toTarget.every(Number.isFinite), `2 ${label}: every spot reaches 0.2% pot given time (${toTarget.filter(Number.isFinite).length}/${toTarget.length})`);
  ok(indiff.every(x => x.ok), `2 ${label}: best-response consistency after the deep solve: at the hero's node the range gains at most ${(100 * Math.max(...indiff.map(x => x.ratio))).toFixed(0)}% of what the exploitability allows (want ≤ 100%); average gap per hand ≤ ${pc2(Math.max(...indiff.map(x => x.avgGap)))} pot; valuesAt and nodeValues agree in ${indiff.filter(x => x.agree).length}/${indiff.length}`);
  console.log(`   ${label} at the shipped budget (120 ms + lock): exploitability median ${pc2(median(prodExpl))}, p95 ${pc2(quant(prodExpl, 0.95))}, max ${pc2(Math.max(...prodExpl))} pot; evaluate() median ${median(prodMs).toFixed(0)} ms, p95 ${quant(prodMs, 0.95).toFixed(0)} ms`);
  return { n, prodExpl: { median: median(prodExpl), p95: quant(prodExpl, 0.95), max: Math.max(...prodExpl) }, prodMs: { median: median(prodMs), p95: quant(prodMs, 0.95) },
    toTarget: { median: median(toTarget), p95: quant(toTarget, 0.95), max: Math.max(...toTarget), under60: hit },
    wasmToTarget: { median: median(wT), p95: quant(wT, 0.95), max: Math.max(...wT), under60: hitW, n: wT.length, iters: median(wIt) }, nodeGain: Math.max(...indiff.map(x => x.ratio)), avgGap: Math.max(...indiff.map(x => x.avgGap)), ownGap: Math.max(...indiff.map(x => x.own)) };
}
if (want(2)) {
  console.log('\n== 2. Real NLHE rivers ==');
  M['2.chip'] = riverChecks('chip EV', chipSpots());
  M['2.icm'] = riverChecks('ICM 4-handed bubble', icmSpots());
}

/* ========== 3. stops on powers of 4 and on the clock ========== */
function stratOk(sol, N0) {
  let worst = 0, bad = 0;
  sol.tree.forEach((nd, id) => {
    if (nd.type !== 0) return;
    const S = sol.strategyAt(id), k = nd.acts.length;
    for (let i = 0; i < N0; i++) {
      let s = 0; for (let a = 0; a < k; a++) { const x = S[a * N0 + i]; if (!Number.isFinite(x) || x < -1e-12) bad++; s += x; }
      worst = Math.max(worst, Math.abs(s - 1));
    }
  });
  return { worst, bad };
}
if (want(3)) {
  console.log('\n== 3. Stops on powers of 4 and on the clock ==');
  for (const [lbl, s] of [['chip', chipSpots()[0]], ['ICM', icmSpots()[0]]]) {
    const G = s.G, E = PT.evaluate(G, G.hero), spec = PT.riverSpec(G, G.hero, 'base', sizesOf(E), false, false), N0 = spec.combos.a.length;
    const ex = [];
    for (const it of [1, 4, 16, 64, 256]) {
      const sol = PT.riverSolve(Object.assign({}, spec, { maxIter: it, maxMs: 1e9, target: 0, checkEvery: 1e9 }));
      const r = stratOk(sol, N0); ex.push(sol.exploitPct);
      ok(sol.iters === it && r.bad === 0 && r.worst < 1e-9 && Number.isFinite(sol.exploitPct) && sol.exploitPct > -1e-9,
        `3 ${lbl} ${tag(s, G)}: stop at ${it} iteration${it > 1 ? 's' : ''}: ${sol.iters} run, every combo's strategy sums to 1 (worst error ${r.worst.toExponential(1)}), ${r.bad} bad values, exploitability ${pc2(sol.exploitPct)} pot`);
    }
    ok(ex[4] < ex[1] && ex[3] < ex[1], `3 ${lbl}: exploitability falls with iterations: ${ex.map(pc2).join(' → ')}`);
    for (const ms of [0, 5]) {
      const sol = PT.riverSolve(Object.assign({}, spec, { maxIter: 600, maxMs: ms, target: 0.002 })), r = stratOk(sol, N0);
      ok(sol.iters >= 1 && r.bad === 0 && r.worst < 1e-9 && Number.isFinite(sol.exploitPct), `3 ${lbl}: ${ms} ms budget stops after ${sol.iters} iteration(s) (${sol.stop}) with normalised strategies (worst ${r.worst.toExponential(1)})`);
    }
  }
}

/* ========== 4. evaluate() ========== */
const appSrc = fs.readFileSync(path.join(JS, 'app.js'), 'utf8');
const solverMix = new Function((/function solverMix\(d\) \{[\s\S]*?\n\}/.exec(appSrc) || ['function solverMix() { return null; }'])[0] + '\nreturn solverMix;')();
const rareNote = new Function('PT', (/function rareNote\(d\) \{[\s\S]*?\n\}/.exec(appSrc) || ['function rareNote() { return null; }'])[0] + '\nreturn rareNote;')(PT);
if (want(4)) {
  console.log('\n== 4. evaluate() ==');
  /* the "provisional" note: quick river and quick turn grades at a line under PT.PROVISIONAL_SHARE of the opponent's
     range, until the final grade lands; never on flops, on final grades, on saved or re-rooted ones */
  {
    const dec = (m, street, s) => ({ street, solve: Object.assign({ m, share: 0.05 }, s) });
    const cases = [
      ['quick river, 5%', dec('River CFR', 3), /^Provisional: only about 5% of your opponent's range/],
      ['quick turn, 0.47%', dec('Street CFR', 2, { share: 0.0047 }), /^Provisional: less than 1% of your opponent's range/],
      ['quick turn, while the exact turn solve runs', dec('Street CFR', 2, { deep: 'run' }), /^Provisional: /],
      ['quick turn, 12%', dec('Street CFR', 2, { share: 0.12 }), null],
      ['quick flop', dec('Street CFR', 1), null],
      ['final turn grade', dec('Exact turn', 2), null],
      ['turn after the final grade', dec('Street CFR', 2, { deep: 'done' }), null],
      ['re-rooted quick turn', dec('Street CFR', 2, { rerooted: true }), null],
      ['saved quick turn', dec('Street CFR', 2, { saved: true }), null],
      ['quick turn, share unknown', dec('Street CFR', 2, { share: null }), null]];
    const bad = cases.filter(([, d, re]) => { const t = rareNote(d); return re ? !re.test(t || '') : t !== ''; });
    ok(!bad.length, `4 provisional note: shown for quick river and quick turn grades under ${PT.PROVISIONAL_SHARE * 100}% of the opponent's range, not otherwise (${cases.length - bad.length}/${cases.length} cases${bad.length ? '; wrong: ' + bad.map(c => c[0]).join(', ') : ''})`);
  }
  const s = chipSpots().find(x => PT.legal(x.G, x.G.hero).canRaise) || chipSpots()[0], G = s.G, h = G.hero;
  const E = PT.evaluate(G, h);
  const d = { solve: { m: E.method }, opts: E.opts.map((o, j) => ({ label: o.label, freq: E.res.base[j].freq, custom: o.custom })), idx: 0 };
  const mix = solverMix(d), tot = (mix || '').split(' / ').reduce((a, x) => a + (parseInt(x, 10) || 0), 0);
  ok(E.method === 'River CFR' && /^\d+% \S.*?( \/ \d+% \S.*?)*$/.test(mix || '') && tot >= 95 && tot <= 101,
    `4 ${tag(s, G)}: the grade's mix line: "${mix}" (${tot}% shown; options under 1% are left out)`);
  const L = PT.legal(G, h);
  if (L.canRaise) {
    const taken = new Set(E.opts.filter(o => o.kind === 'raise').map(o => o.to));
    let to = Math.round((L.minTo + L.maxTo) / 2 / 10) * 10 + 7; while (taken.has(to)) to += 10;
    const before = E.opts.length, o = PT.evalCustom(G, h, E, to), j = E.opts.indexOf(o), row = E.res.base[j];
    ok(E.method === 'River CFR' && E.opts.length === before + 1 && j >= 0 && row && row.solver && Number.isFinite(row.ev) && Number.isFinite(row.freq) && !rowsOk(E).length,
      `4 custom size ${o.label}: re-solved with it on the tree (${E.method}), its row ${row ? f2(row.ev) + 'bb @' + pc(row.freq) : 'missing'}, all ${E.opts.length} rows valid, frequencies sum to ${E.res.base.reduce((a, r) => a + r.freq, 0).toFixed(6)}`);
  } else ok(false, '4 no chip spot where the hero can raise (custom size not tested)');
  /* 3+ way rivers: everyone calls preflop and checks to the hero on the river (random hands rarely get there) */
  const multiway = (n, seed) => {
    PT.seed(seed);
    const g = PT.createHand({ format: 'cash' }, Array.from({ length: n }, (_, i) => ({ name: 'P' + i, type: i === PT.sbIdx(n) ? 'hero' : 'reg', stack: 100 * BB })));
    let guard = 0;
    while (!g.over && guard++ < 200 && !(g.street === 3 && g.toAct === g.hero)) { const L = PT.legal(g, g.toAct); PT.act(g, g.toAct, L.toCall ? 'call' : 'check', 0); }
    return g;
  };
  const multi = [[3, 71], [4, 72], [6, 73]].map(([n, sd]) => multiway(n, sd)), ms = multi.map(g => PT.evaluate(g, g.hero));
  ok(multi.every(g => g.street === 3 && nLive(g) >= 3) && ms.every(e => e.method === 'Lookahead' && e.res.base.every(r => !r.solver) && !rowsOk(Object.assign({}, e, { res: { base: e.res.base.map(r => Object.assign({ raw: r.ev, freq: 1 / e.opts.length }, r)) } })).filter(x => /NaN/.test(x)).length),
    `4 3+ way rivers stay on the lookahead: ${multi.map((g, k) => `${nLive(g)} players → ${ms[k].method}`).join('; ')}`);
  const pf = PT.createHand({ format: 'cash', heroCards: C('9s8s') }, [{ name: 'H', type: 'hero', stack: 1000 }, { name: 'V', type: 'reg', stack: 1000 }]);
  const Ep = PT.evaluate(pf, 0), dp = { solve: { m: Ep.method }, opts: Ep.opts.map((o, j) => ({ label: o.label, freq: Ep.res.base[j].freq })), idx: 0 };
  ok(Ep.method === 'Push/fold CFR' && /^\d+% /.test(solverMix(dp) || ''), `4 heads-up 10bb preflop: ${Ep.method}, mix "${solverMix(dp)}"`);
}

/* ========== 5. nodelocking a calling station ========== */
function eqVs(sp, k, r) {
  const a = sp.combos.a, b = sp.combos.b, sc = sp.combos.score; let w = 0, e = 0;
  for (let j = 0; j < r.length; j++) { const x = r[j]; if (!x || a[j] === a[k] || a[j] === b[k] || b[j] === a[k] || b[j] === b[k]) continue; w += x; e += x * (sc[k] > sc[j] ? 1 : sc[k] === sc[j] ? 0.5 : 0); }
  return w > 0 ? e / w : NaN;
}
if (want(5)) {
  console.log('\n== 5. Nodelocking a calling station ==');
  const lockSolve = { maxMs: 1e9, maxIter: 300, target: 0.001 };
  const list = spots(6, k => ({ format: 'cash', tableSize: 2, depth: [100, 40, 200][k % 3], stage: 'chip', ante: false, villainType: 'reg' }), 61000, G => nLive(G) === 2 && PT.legal(G, G.hero).toCall === 0 && PT.legal(G, G.hero).canRaise);
  const agg = { air: [0, 0, 0], thin: [0, 0, 0] }; // weight, bet share in equilibrium, bet share against the station
  let used = 0;
  for (const s of list) {
    const G = s.G, h = G.hero, E = PT.evaluate(G, h);
    const D = PT.riverDecision(G, h, 'base', sizesOf(E), { lockType: PT.TYPES.station, solve: lockSolve, lockSolve });
    if (!D || !D.lockSol || D.v.acts[0].kind !== 'check') { console.log(`   ${tag(s, G)}: skipped (${!D ? 'no solve' : 'not first to act'})`); continue; }
    used++;
    const sp = D.spec, hp = sp.hp, N0 = sp.combos.a.length, node = D.node, wH = sp.w[hp];
    const vR = D.sol.reachAt(node)[1 - hp], sB = D.sol.strategyAt(node), sL = D.lockSol.strategyAt(node);
    const loc = { air: [0, 0, 0], thin: [0, 0, 0] };
    for (let k = 0; k < N0; k++) {
      if (!wH[k]) continue;
      const e = eqVs(sp, k, vR), cat = e < 0.15 ? 'air' : e >= 0.5 && e < 0.75 ? 'thin' : null; if (!cat) continue;
      const w = wH[k]; loc[cat][0] += w; loc[cat][1] += w * (1 - sB[k]); loc[cat][2] += w * (1 - sL[k]);
    }
    for (const c of ['air', 'thin']) for (let x = 0; x < 3; x++) agg[c][x] += loc[c][x];
    const sh = (c, x) => loc[c][0] ? pc(loc[c][x] / loc[c][0]) : '-';
    console.log(`   ${tag(s, G)} ${hp ? 'IP' : 'OOP'}: air (equity < 15%) bets ${sh('air', 1)} → ${sh('air', 2)} against the station; thin value (50-75%) bets ${sh('thin', 1)} → ${sh('thin', 2)}; lock solve ${D.lockSol.iters} it, ${pc2(D.lockSol.exploitPct)} pot`);
  }
  const air0 = agg.air[1] / agg.air[0], air1 = agg.air[2] / agg.air[0], th0 = agg.thin[1] / agg.thin[0], th1 = agg.thin[2] / agg.thin[0];
  ok(used >= 4 && air0 > 0.02 && air1 < 0.5 * air0, `5 pure bluffs drop against a station: air bets ${pc(air0)} in equilibrium → ${pc(air1)} locked (${used} spots)`);
  ok(used >= 4 && th1 > th0 + 0.05, `5 thinner value against a station: hands with 50-75% equity bet ${pc(th0)} → ${pc(th1)}`);
  M['5'] = { spots: used, air: [air0, air1], thin: [th0, th1] };
}

/* ========== 6. push/fold ========== */
if (want(6)) {
  console.log('\n== 6. Push/fold ==');
  const t0 = performance.now(); PT.pushFoldPairs(); PT.pushFoldSolve({ TS: 500, TB: 500, cS: 50, cB: 100, D: 0 }); const init = performance.now() - t0;
  const g10 = { TS: 1000, TB: 1000, cS: 50, cB: 100, D: 0 };
  const runs = [0, 1, 2, 3, 4].map(() => PT.pushFoldSolve(g10)), sol = runs[runs.length - 1], ms = median(runs.map(r => r.ms));
  const ps = sol.pushShare(), cs = sol.callShare();
  ok(ps >= 0.55 && ps <= 0.65 && cs >= 0.35 && cs <= 0.42 && sol.expl < 0.005,
    `6 10bb heads-up chip EV: small blind pushes ${pc(ps)} (want 55-65%), big blind calls ${pc(cs)} (want 35-42%), exploitability ${sol.expl.toFixed(4)}bb (want < 0.005), ${sol.iters} iterations`);
  ok(ms < 5, `6 solve time ${ms.toFixed(2)} ms median of 5 (want < 5 ms); one-off table setup (PAIR_CNT, equity table) ${init.toFixed(0)} ms per session`);
  for (const d of [3, 6, 15]) {
    const s = PT.pushFoldSolve({ TS: d * BB, TB: d * BB, cS: 50, cB: 100, D: 0 });
    ok(s.expl < 0.005 && s.ms < 5, `6 ${d}bb: push ${pc(s.pushShare())}, call ${pc(s.callShare())}, ${s.expl.toFixed(4)}bb, ${s.ms.toFixed(2)} ms`);
  }
  // the policy: bots, range reads, the grade
  const G = PT.createHand({ format: 'cash', heroCards: C('Kd7c') }, [{ name: 'S', type: 'reg', stack: 1000 }, { name: 'H', type: 'hero', stack: 1000 }]);
  const sb = PT.sbIdx(2), pol = PT.policyFor(G, sb, 'base');
  let dev = 0; for (let k = 0; k < 169; k++) dev = Math.max(dev, Math.abs(pol.p[k * 3 + 2] - sol.push[k]));
  ok(pol.pushFold === 1 && pol.raiseTo === 1000 && dev < 1e-6, `6 bots: the small blind's policy at 10bb is the solved push range (largest difference ${dev.toExponential(1)}), shoving to ${pol.raiseTo / BB}bb`);
  const prior = Float32Array.from(G.trk.base[sb]);
  PT.act(G, sb, 'raise', 1000);
  const post = G.trk.base[sb], ratio = k => post[k] / prior[k];
  let minIn = Infinity, maxOut = 0; for (let k = 0; k < 169; k++) { if (sol.push[k] >= 0.99) minIn = Math.min(minIn, ratio(k)); else if (sol.push[k] <= 0.01) maxOut = Math.max(maxOut, ratio(k)); }
  ok(minIn > 50 * maxOut, `6 range reads: after the shove every pushing class keeps at least ${(minIn / maxOut).toFixed(0)}x the weight of any folding class`);
  const E = PT.evaluate(G, 1), k7 = PT.classOf(G.players[1].hand[0], G.players[1].hand[1]), ci = E.opts.findIndex(o => o.kind === 'call'), fi = E.opts.findIndex(o => o.kind === 'fold');
  ok(E.method === 'Push/fold CFR' && E.cfr.role === 'bb' && E.res.base[fi].ev === 0 && Math.abs(E.res.base[ci].freq - sol.call[k7]) < 1e-6 && E.cfr.explBB < 0.005,
    `6 grade: K7o facing the shove: ${E.method}, call ${f2(E.res.base[ci].ev)}bb at the solver's ${pc(E.res.base[ci].freq)} (solved ${pc(sol.call[k7])}), fold ${E.res.base[fi].ev}`);
  // ICM: a 4-handed bubble, everyone 10bb, CO and button fold
  const cfg = { format: 'mtt', ante: true, stage: 'bubble', prizes: PT.PRIZES.bubble4 };
  const B4 = PT.createHand(cfg, [0, 1, 2, 3].map(i => ({ name: 'P' + i, type: i === 3 ? 'hero' : 'reg', stack: 1000 })));
  PT.act(B4, 0, 'fold'); PT.act(B4, 1, 'fold');
  const sp = PT.pushFoldSpot(B4, 2), icmRuns = [0, 1, 2, 3, 4].map(() => PT.pushFoldSolve(sp.g)), icm = icmRuns[4], icmMs = median(icmRuns.map(r => r.ms));
  const chip = PT.pushFoldSolve({ TS: sp.g.TS, TB: sp.g.TB, cS: sp.g.cS, cB: sp.g.cB, D: sp.g.D });
  // on the bubble the caller tightens hard (losing a call busts it); the pusher gains fold equity and may push wider
  ok(sp && sp.g.icm && icm.expl < 0.005 && icm.callShare() < chip.callShare() - 0.05,
    `6 ICM bubble (4 left, 3 paid, 10bb each): big blind calls ${pc(icm.callShare())} vs ${pc(chip.callShare())} chip EV; small blind pushes ${pc(icm.pushShare())} vs ${pc(chip.pushShare())}; exploitability ${icm.expl.toFixed(4)}bb, ${icm.iters} iterations`);
  ok(icmMs < 5, `6 ICM solve time ${icmMs.toFixed(2)} ms median of 5 (want < 5 ms); the first ICM solve in a session ${icmRuns[0].ms.toFixed(2)} ms (compiling the ICM path)`);
  // the fade: 15bb solved, 20bb half-way, 25bb the regular policy
  const fade = [15, 20, 25].map(d => { const g = PT.createHand({ format: 'cash' }, [{ name: 'S', type: 'reg', stack: d * BB }, { name: 'H', type: 'hero', stack: d * BB }]); const p = PT.policyFor(g, 0, 'base'); return p.pushFold || 0; });
  ok(fade[0] === 1 && Math.abs(fade[1] - 0.5) < 1e-9 && fade[2] === 0, `6 fade into the regular policy: solved weight ${fade.join(' / ')} at 15 / 20 / 25bb`);
  M['6'] = { push10: ps, call10: cs, ms, init, icm: { push: icm.pushShare(), call: icm.callShare(), ms: icmMs, firstMs: icmRuns[0].ms }, chip: { push: chip.pushShare(), call: chip.callShare() } };
}

/* ========== 7. preflop table ========== */
if (want(7)) {
  console.log('\n== 7. Preflop table ==');
  const B = require(path.join(ROOT, 'tools', 'build_preflop_table.js'));
  // encoding: 2 bytes per class, the raise share is 250 - fold - call
  PT.seed(11);
  const rnd = new Float32Array(507); for (let k = 0; k < 169; k++) { const x = [PT.rnd(), PT.rnd(), PT.rnd() * (k % 3)], s = x[0] + x[1] + x[2]; for (let a = 0; a < 3; a++) rnd[k * 3 + a] = x[a] / s; }
  const bytes = PT.preflopEncode(rnd), back = PT.preflopDecode(bytes);
  let err = 0, over = 0; for (let x = 0; x < 507; x++) err = Math.max(err, Math.abs(back[x] - rnd[x])); for (let k = 0; k < 169; k++) if (bytes[2 * k] + bytes[2 * k + 1] > 250) over++;
  ok(bytes.length === 338 && over === 0 && err <= 2 / 3 / 250 + 1e-6 && PT.preflopB64.enc(bytes).length === 452,
    `7 encoding: ${bytes.length} bytes per node (${PT.preflopB64.enc(bytes).length} base64 characters), worst error on random 3-action shares ${err.toFixed(5)} (want ≤ 2/3 of a 1/250 step = ${(2 / 750).toFixed(5)}), fold + call never over 250`);
  // the shipped table: valid, and the baseline equal to fresh solves
  const data = PT.PREFLOP_DATA, solverNodes = data.nodes.filter(r => r.src === 'solver');
  let worst = 0; const solves = {};
  for (const r of solverNodes) {
    const [fmt, n, pos, sit] = r.k.split('|'), ante = /\+ante/.test(fmt), X = r.d * BB;
    const key = (ante ? 'a' : '') + r.d; let s = solves[key];
    if (!s) s = solves[key] = PT.pushFoldSolve({ TS: X, TB: X, cS: 50, cB: 100, D: ante ? BB : 0 }, { maxMs: 1e9, maxIter: 20000, target: 0.005 });
    const p = PT.preflopDecode(PT.preflopB64.dec(r.s)), col = sit === 'rfi' ? 2 : 1;
    for (let k = 0; k < 169; k++) worst = Math.max(worst, Math.abs(p[k * 3 + col] - (col === 2 ? s.push[k] : s.call[k])));
    if (n !== '2' || !(pos === 'BTN' ? sit === 'rfi' && r.jam : pos === 'BB' && sit === 'vsJam@BTN')) worst = Infinity;
  }
  let checked = 0; try { checked = B.checkTable(B.engine(), data, 'shipped table'); } catch (e) { console.log('   ' + e.message); }
  ok(solverNodes.length === 80 && checked === data.nodes.length && worst <= 1 / 500 + 1e-6,
    `7 shipped table: ${data.nodes.length} nodes valid; ${solverNodes.length} baseline nodes (heads-up push / call, 4 formats x 10 depths) match fresh push/fold solves within ${worst.toFixed(5)} (want ≤ 1/500)`);
  // lookup: exact at a stored depth, linear between, nothing outside
  const at10 = PT.preflopLookup('cash|2|BTN|rfi', 10), at8 = PT.preflopLookup('cash|2|BTN|rfi', 8), at9 = PT.preflopLookup('cash|2|BTN|rfi', 9);
  let ie = 0; for (let x = 0; x < 507; x++) ie = Math.max(ie, Math.abs(at9.p[x] - 0.5 * (at8.p[x] + at10.p[x])));
  ok(at10 && at10.t === 0 && at9.t === 0.5 && at9.d.join('-') === '8-10' && ie < 1e-6 && at9.jam && PT.preflopLookup('cash|2|BTN|rfi', 40) === null && PT.preflopLookup('cash|6|CO|rfi', 100) === null && PT.preflopLookup('cash|2|BTN|rfi', 1.5) === null,
    `7 lookup: exact at 10bb, 9bb half-way between 8 and 10 (largest deviation ${ie.toExponential(1)}), null at 40bb, at 1.5bb and for a spot with no chart`);
  // keys from the game state
  const hu = PT.createHand({ format: 'mtt', ante: true }, [{ name: 'S', type: 'reg', stack: 1000 }, { name: 'H', type: 'hero', stack: 1000 }]);
  const k1 = PT.preflopNode(hu, 0); PT.act(hu, 0, 'raise', 1000); const k2 = PT.preflopNode(hu, 1);
  ok(k1 && k1.key === 'mtt+ante|2|BTN|rfi' && k1.depth === 9 && k2 && k2.key === 'mtt+ante|2|BB|vsJam@BTN', `7 keys: first in ${k1 && k1.key} at ${k1 && k1.depth}bb (the big blind paid a 1bb ante), facing the shove ${k2 && k2.key}`);
  // fallback: no chart → the regular policy, unchanged
  const six = (P, types) => { const g = P.createHand({ format: 'cash', heroCards: C('2c2d') }, [0, 1, 2, 3, 4, 5].map(i => ({ name: 'P' + i, type: i === 5 ? 'hero' : (types && types[i]) || 'reg', stack: 100 * BB }))); P.act(g, 0, 'fold'); P.act(g, 1, 'fold'); return g; };
  const g6 = six(PT), co = 2, pol = PT.policyFor(g6, co, 'base'), pre = PT.prePolicy(PT.preView(g6, co), PT.TYPES.reg);
  let fd = 0; for (let x = 0; x < 507; x++) fd = Math.max(fd, Math.abs(pol.p[x] - pre.p[x]));
  ok(PT.preflopPolicy(g6, co, 'base', () => pre) === null && fd === 0 && pol.raiseTo === pre.raiseTo && !pol.table, `7 fallback: CO first in at 100bb has no chart, so the bots play prePolicy unchanged (difference ${fd})`);
  // import: a CSV chart for CO first in at 100bb and a JSON chart at 50bb, into a copy of the table
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-cfr-')), table = path.join(tmp, 'preflop_data.js');
  try {
    fs.copyFileSync(path.join(JS, 'preflop_data.js'), table);
    const chart = (shift) => { const p = new Float32Array(507); for (let k = 0; k < 169; k++) { const [hi, lo] = PT.classRanks(k), st = hi + lo + (PT.classIsPair(k) ? 12 : 0) + (PT.classIsSuited(k) ? 2 : 0) + shift; const r = st >= 22 ? 1 : st >= 18 ? 0.5 : 0, c = st === 17 ? 0.2 : 0; p[k * 3] = 1 - r - c; p[k * 3 + 1] = c; p[k * 3 + 2] = r; } return p; };
    const c100 = chart(0), c50 = chart(-3);
    const csv = ['format,n,pos,sit,depth,hand,fold,call,raise'].concat(Array.from({ length: 169 }, (_, k) => `cash,6,CO,rfi,100,${PT.className(k)},${c100[k * 3].toFixed(4)},${c100[k * 3 + 1].toFixed(4)},${c100[k * 3 + 2].toFixed(4)}`)).join('\n');
    const json = JSON.stringify([{ format: 'cash', n: 6, pos: 'CO', sit: 'rfi', depth: 50, strategy: Object.fromEntries(Array.from({ length: 169 }, (_, k) => [PT.className(k), k % 2 ? [100 * c50[k * 3], 100 * c50[k * 3 + 1], 100 * c50[k * 3 + 2]] : { fold: c50[k * 3], call: c50[k * 3 + 1], raise: c50[k * 3 + 2] }])) }]);
    fs.writeFileSync(path.join(tmp, 'co.csv'), csv); fs.writeFileSync(path.join(tmp, 'co.json'), json);
    const log = B.main(['--import', path.join(tmp, 'co.csv'), '--import', path.join(tmp, 'co.json'), '--out', table]);
    const P2 = engine({ preflop_data: table }), stored = P2.PREFLOP_DATA.nodes.filter(r => r.src === 'import');
    ok(stored.length === 2 && P2.PREFLOP_DATA.nodes.length === 82 && /82 nodes \(2 imported\)/.test(log.join('\n')), `7 import: ${log[log.length - 1].replace(table, 'the copy')}`);
    const g = six(P2), pol2 = P2.policyFor(g, co, 'base'), pre2 = P2.prePolicy(P2.preView(g, co), P2.TYPES.reg);
    let de = 0; for (let x = 0; x < 507; x++) de = Math.max(de, Math.abs(pol2.p[x] - c100[x]));
    ok(pol2.table && pol2.table.src === 'import' && de <= 1 / 500 + 1e-4 && pol2.raiseTo === pre2.raiseTo, `7 imported chart in play: CO first in at 100bb follows it (largest difference ${de.toFixed(4)}), raising to prePolicy's ${pol2.raiseTo / BB}bb`);
    const mid = P2.preflopLookup('cash|6|CO|rfi', 75), lo = P2.preflopLookup('cash|6|CO|rfi', 50).p, hi = P2.preflopLookup('cash|6|CO|rfi', 100).p;
    let me = 0; for (let x = 0; x < 507; x++) me = Math.max(me, Math.abs(mid.p[x] - 0.5 * (lo[x] + hi[x])));
    let je = 0; for (let x = 0; x < 507; x++) je = Math.max(je, Math.abs(lo[x] - c50[x]));
    ok(mid.src === 'import' && me < 1e-6 && je <= 1 / 500 + 1e-4, `7 75bb interpolates the 50bb (JSON, mixed percent / fraction rows: error ${je.toFixed(4)}) and 100bb charts (deviation ${me.toExponential(1)})`);
    // bots: pure raises always raise, pure folds always fold
    const AA = PT.parseClass('AA'), T2 = PT.parseClass('T2o'); let ra = 0, fo = 0;
    g.players[co].hand = C('AhAs'); for (let t = 0; t < 40; t++) { P2.seed(100 + t); if (P2.botDecide(g, co).kind === 'raise') ra++; }
    g.players[co].hand = C('Th2s'); for (let t = 0; t < 40; t++) { P2.seed(200 + t); if (P2.botDecide(g, co).kind === 'fold') fo++; }
    ok(c100[AA * 3 + 2] === 1 && c100[T2 * 3] === 1 && ra === 40 && fo === 40, `7 bots follow the chart: AA raises ${ra}/40, T2o folds ${fo}/40`);
    const gs = six(P2, { 2: 'station' }), act = P2.policyFor(gs, co, 'act'), base2 = P2.policyFor(gs, co, 'base');
    ok(!act.table && base2.table && base2.table.src === 'import', '7 a styled player (station) keeps its own read under "vs. Table"; balanced play uses the chart');
    // a rebuild keeps imported charts; --drop-imports removes them
    B.main(['--out', table]); const kept = engine({ preflop_data: table }).PREFLOP_DATA.nodes.filter(r => r.src === 'import').length;
    B.main(['--drop-imports', '--out', table]); const dropped = engine({ preflop_data: table }).PREFLOP_DATA.nodes.filter(r => r.src === 'import').length;
    ok(kept === 2 && dropped === 0, `7 rebuild keeps the ${kept} imported charts; --drop-imports leaves ${dropped}`);
    // hostile input
    const BP = B.engine(), lines = csv.split('\n'), throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };
    const cases = [
      ['a missing class', () => B.parseCSV(BP, lines.slice(0, -1).join('\n'), 'x.csv'), /missing/],
      ['a class listed twice', () => B.parseCSV(BP, lines.concat([lines[1]]).join('\n'), 'x.csv'), /twice/],
      ['a position that does not exist', () => B.parseCSV(BP, lines.map((l, i) => i ? l.replace(',CO,', ',XX,') : l).join('\n'), 'x.csv'), /does not exist/],
      ['shares not summing to 1', () => B.parseCSV(BP, lines.map((l, i) => i === 1 ? l.replace(/,[^,]*$/, ',0.5') : l).join('\n'), 'x.csv'), /sum to/],
      ['an unknown hand', () => B.parseCSV(BP, lines.map((l, i) => i === 1 ? l.replace(/,(\w+),([^,]*),([^,]*),([^,]*)$/, ',ZZ,$2,$3,$4') : l).join('\n'), 'x.csv'), /not a hand class/],
      ['a bad situation', () => B.parseCSV(BP, lines.map((l, i) => i ? l.replace(',rfi,', ',vsLimp,') : l).join('\n'), 'x.csv'), /situation/],
      ['a missing column', () => B.parseCSV(BP, lines.map(l => l.split(',').slice(0, 8).join(',')).join('\n'), 'x.csv'), /raise/],
      ['broken JSON', () => B.parseJSON(BP, '[{', 'x.json'), /not valid JSON/],
      ['the big blind first in', () => B.parseCSV(BP, lines.map((l, i) => i ? l.replace(',CO,', ',BB,') : l).join('\n'), 'x.csv'), /never first in/]
    ];
    const res = cases.map(([lbl, f, re]) => [lbl, throws(f, re)]);
    ok(res.every(x => x[1]), `7 the importer refuses ${res.map(([l, r]) => l + (r ? '' : ' (NOT refused)')).join(', ')}`);
    const before = fs.readFileSync(table, 'utf8'); fs.writeFileSync(path.join(tmp, 'bad.csv'), lines.slice(0, -1).join('\n'));
    const refused = throws(() => B.main(['--import', path.join(tmp, 'bad.csv'), '--out', table]), /missing/);
    ok(refused && fs.readFileSync(table, 'utf8') === before, '7 a refused import leaves the table file untouched');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

  /* ---- table v 2 (Phase 4A): EVs, the new situations, the ICM stage, sizes, the hero's grade from a chart ---- */
  {
    PT.seed(12);
    const ev = new Float32Array(507); for (let x = 0; x < 507; x++) ev[x] = x % 3 ? (PT.rnd() - 0.5) * 600 : 0;
    ev[4] = 500; ev[5] = -500; // clamped to ±327.67
    const eb = PT.preflopEncodeEV(ev), eback = PT.preflopDecodeEV(eb);
    let ee = 0; for (let x = 0; x < 507; x++) if (Math.abs(ev[x]) <= 327.67) ee = Math.max(ee, Math.abs(eback[x] - ev[x]));
    ok(eb.length === 1014 && PT.preflopB64.enc(eb).length === 1352 && ee <= 0.005 + 1e-5 && Math.abs(eback[4] - 327.67) < 1e-4 && Math.abs(eback[5] + 327.67) < 1e-4,
      `7 v2 EVs: ${eb.length} bytes (${PT.preflopB64.enc(eb).length} base64 characters), worst error ${ee.toFixed(4)}bb (want ≤ 0.005), clamped at ±327.67bb`);
    ok(PT.PREFLOP_DATA.v === 2, '7 the shipped table is v 2');
    // the new situations and the stage in the key
    const mk = (P, cfg) => P.createHand(Object.assign({ format: 'cash', heroCards: C('2c2d') }, cfg), [0, 1, 2, 3, 4, 5].map(i => ({ name: 'P' + i, type: i === 5 ? 'hero' : 'reg', stack: 100 * BB })));
    const sq = mk(PT); PT.act(sq, 0, 'raise', 250); PT.act(sq, 1, 'call');
    const t3 = mk(PT); PT.act(t3, 0, 'raise', 250); PT.act(t3, 1, 'fold'); PT.act(t3, 2, 'raise', 800); for (const i of [3, 4, 5]) PT.act(t3, i, 'fold');
    const n3 = PT.preflopNode(t3, 0); PT.act(t3, 0, 'raise', 2000); const n4 = PT.preflopNode(t3, 2);
    const t3c = mk(PT); PT.act(t3c, 0, 'raise', 250); PT.act(t3c, 1, 'call'); PT.act(t3c, 2, 'raise', 900); for (const i of [3, 4, 5]) PT.act(t3c, i, 'fold');
    const bub = mk(PT, { format: 'mtt', stage: 'bubble' }), fin = mk(PT, { format: 'mtt', stage: 'final' }), early = mk(PT, { format: 'mtt', stage: 'early' });
    const keys = [PT.preflopNode(sq, 2), n3, n4, PT.preflopNode(t3c, 0), PT.preflopNode(bub, 0), PT.preflopNode(fin, 0), PT.preflopNode(early, 0)].map(x => x && x.key);
    ok(keys[0] === 'cash|6|CO|squeeze@UTG' && keys[1] === 'cash|6|UTG|vs3bet@CO' && keys[2] === 'cash|6|CO|vs4bet@UTG' && keys[3] === null &&
      keys[4] === 'mtt|6|UTG|rfi|bubble' && keys[5] === 'mtt|6|UTG|rfi|final' && keys[6] === 'mtt|6|UTG|rfi',
      `7 v2 keys: ${keys.slice(0, 3).join(', ')}; a 3-bet with a caller left in has no node; ICM spots key their stage (${keys[4]}, ${keys[5]}), others not (${keys[6]})`);
    // charts with stage, sizes and EVs, imported into a copy of the table
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-cfr2-')), table2 = path.join(tmp2, 'preflop_data.js');
    try {
      fs.copyFileSync(path.join(JS, 'preflop_data.js'), table2);
      const raiseAll = c => Object.fromEntries(Array.from({ length: 169 }, (_, k) => [PT.className(k), c(k)]));
      const strat = raiseAll(k => k === PT.parseClass('AA') ? [0, 0, 1] : k === PT.parseClass('T2o') ? [1, 0, 0] : [0.5, 0.2, 0.3]);
      const evs = d => raiseAll(k => [0, -0.4 + d, k === PT.parseClass('AA') ? 2.5 + d : -1 + d]);
      const nodes = [
        { format: 'mtt', n: 6, pos: 'UTG', sit: 'rfi', depth: 100, strategy: strat },
        { format: 'mtt', n: 6, pos: 'UTG', sit: 'rfi', depth: 100, stage: 'bubble', sz: 2.2, strategy: strat },
        { format: 'cash', n: 6, pos: 'CO', sit: 'rfi', depth: 50, sz: 2, strategy: strat, ev: evs(0) },
        { format: 'cash', n: 6, pos: 'CO', sit: 'rfi', depth: 150, sz: 3, strategy: strat, ev: evs(1) },
        { format: 'cash', n: 6, pos: 'BTN', sit: 'rfi', depth: 100, sz: 500, strategy: strat }];
      fs.writeFileSync(path.join(tmp2, 'v2.json'), JSON.stringify(nodes));
      const log2 = B.main(['--import', path.join(tmp2, 'v2.json'), '--out', table2]);
      const P3 = engine({ preflop_data: table2 }), ck = B.checkTable(B.engine(table2), P3.PREFLOP_DATA, 'copy');
      ok(ck === 85 && P3.PREFLOP_DATA.v === 2 && P3.PREFLOP_DATA.nodes.some(r => r.k === 'mtt|6|UTG|rfi|bubble' && r.sz === 2.2), `7 v2 import: ${log2[log2.length - 1].replace(table2, 'the copy')}, with a bubble node and sizes`);
      // the stage gate: a chip chart never answers an ICM spot; an ICM chart does
      const chipG = mk(P3, { format: 'mtt', stage: 'early' }), bubG = mk(P3, { format: 'mtt', stage: 'bubble' }), finG = mk(P3, { format: 'mtt', stage: 'final' });
      const pc0 = P3.preflopPolicy(chipG, 0, 'base', null), pb = P3.preflopPolicy(bubG, 0, 'base', null), pf0 = P3.preflopPolicy(finG, 0, 'base', null);
      ok(pc0 && pc0.table.key === 'mtt|6|UTG|rfi' && pb && pb.table.key === 'mtt|6|UTG|rfi|bubble' && pb.raiseTo === 220 && pf0 === null,
        `7 v2 stage gate: the chip chart answers the early stage, the bubble chart the bubble (raising to ${pb && pb.raiseTo / BB}bb, its sz), and nothing answers the final table`);
      // sizes: interpolated between depths, clamped to the legal raises
      const co = d => { const g = P3.createHand({ format: 'cash', heroCards: C('AhAs') }, [0, 1, 2, 3, 4, 5].map(i => ({ name: 'P' + i, type: i === 2 ? 'hero' : 'reg', stack: d * BB }))); P3.act(g, 0, 'fold'); P3.act(g, 1, 'fold'); return g; };
      const L100 = P3.preflopLookup('cash|6|CO|rfi', 100), p100 = P3.preflopPolicy(co(100), 2, 'base', null);
      const gTiny = co(100); P3.act(gTiny, 2, 'fold'); const pTiny = P3.preflopPolicy(gTiny, 3, 'base', null);
      ok(Math.abs(L100.sz - 2.5) < 1e-9 && p100.raiseTo === 250 && Math.abs(L100.ev[P3.parseClass('AA') * 3 + 2] - 3) < 0.006 && pTiny && pTiny.raiseTo === P3.legal(gTiny, 3).maxTo,
        `7 v2 sizes: 100bb half-way between 2bb (50bb) and 3bb (150bb) raises to ${p100.raiseTo / BB}bb, EVs interpolate too (AA raise ${L100.ev[P3.parseClass('AA') * 3 + 2].toFixed(2)}bb); a 500bb size is clamped to the button's 100bb all-in`);
      // the hero's grade from the chart: base rows from it, other sizes and the 'act' rows from the lookahead
      const gh = co(100), Eh = P3.evaluate(gh, 2, {}), E0 = PT.evaluate(co(100), 2, {});
      const iF = Eh.opts.findIndex(o => o.kind === 'fold'), iC = Eh.opts.findIndex(o => o.kind === 'call'), iR = Eh.opts.findIndex(o => o.kind === 'raise' && o.to === 250);
      const others = Eh.opts.map((o, i) => i).filter(i => i !== iF && i !== iC && i !== iR);
      // the other sizes keep the lookahead's own rows (which read the hero's range through the chart, so they differ from the shipped table's)
      const sameOthers = others.every(i => !Eh.res.base[i].solver && Number.isFinite(Eh.res.base[i].ev)) && Object.keys(Eh.pfLook).join() === 'fold,call,raise';
      const sameAct = !Eh.res.act || Eh.res.act.every((r, i) => Math.abs(r.ev - E0.res.act[i].ev) < 1e-9);
      ok(Eh.method === 'Preflop table' && iF >= 0 && iR >= 0 && Eh.res.base[iF].ev === 0 && Math.abs(Eh.res.base[iR].ev - 3) < 0.006 && Eh.res.base[iR].freq === 1 && Eh.res.base[iR].solver &&
        (iC < 0 || Eh.res.base[iC].freq === 0) && others.length > 0 && sameOthers && sameAct && Eh.pfLook && Eh.pfLook.raise && E0.method === 'Lookahead',
        `7 v2 hero grade: "${Eh.method}" (the shipped table: "${E0.method}"); AA's fold ${Eh.res.base[iF].ev}bb and raise to 2.5bb ${Eh.res.base[iR].ev.toFixed(2)}bb (freq ${Eh.res.base[iR].freq}) from the chart; ${others.length} other sizes from the lookahead, the vs. Table rows unchanged`);
      const g150 = co(100); g150.players[2].hand = C('Th2s'); const Ef = P3.evaluate(g150, 2, {}), Ef0 = PT.evaluate((() => { const g = co(100); g.players[2].hand = C('Th2s'); return g; })(), 2, {});
      const fi = Ef.opts.findIndex(o => o.kind === 'fold');
      const ci = Ef.opts.findIndex(o => o.kind === 'call'), ri = Ef.opts.findIndex(o => o.kind === 'raise' && o.to === 250);
      ok(Ef.method === 'Preflop table' && Ef.res.base[fi].freq === 1 && Ef.res.base[fi].ev === 0 && Math.abs(Ef.res.base[ci].ev - 0.1) < 0.006 && Math.abs(Ef.res.base[ri].ev + 0.5) < 0.006 && Ef0.method === 'Lookahead',
        `7 v2 hero grade: T2o's chart folds; at 100bb, half-way between its charts: fold 0bb, limp ${Ef.res.base[ci].ev.toFixed(2)}bb, raise ${Ef.res.base[ri].ev.toFixed(2)}bb from the chart`);
    } finally { fs.rmSync(tmp2, { recursive: true, force: true }); }
  }

  /* ---- the preflop lookahead under ICM against the solved push/fold game (docs/accuracy section 7's spots) ---- */
  {
    const SP = require('./lib/spots.js')(PT), rows = [];
    for (const [seed, label, o] of [[78524, 'bubble', { format: 'mtt', stage: 'bubble', tableSize: 9 }], [3668419428, 'final table', { format: 'mtt', stage: 'final', tableSize: 9 }], [78000, 'early, antes', { format: 'mtt', stage: 'early', tableSize: 9 }]]) {
      PT.seed(seed);
      const G = PT.setupSpot(Object.assign({ mode: 'random', villainType: 'reg', sit: 'pushfold', heroPos: 'SB' }, o));
      let g = 0; while (!G.over && g++ < 50 && !(G.toAct === G.hero && G.phase !== 'script')) if (!SP.botStep(G)) break;
      const sp = !G.over && G.toAct === G.hero ? PT.pushFoldSpot(G, G.hero) : null;
      if (!sp || sp.role !== 'sb') { rows.push({ label, miss: true }); continue; }
      const ref = PT.pushFoldSolve(sp.g, { maxIter: 100000, maxMs: 8000, target: 1e-5 }), h = G.hero;
      let ag = 0, tot = 0, pl = 0;
      for (let k = 0; k < 169; k++) {
        const c = PT.CLASS_COMBOS[k][0]; G.players[h].hand = [PT.CA[c], PT.CB[c]];
        const E = PT.evaluate(G, h, {}); if (!E.pfLook || !E.pfLook.allin) continue;
        const look = E.pfLook.allin.ev, w = PT.classSize(k); tot += w; if ((look > 0) === (ref.evPush(k) > 0)) ag += w; if (look > 0) pl += w;
      }
      rows.push({ label, eff: sp.eff, look: pl / tot, ref: ref.pushShare(), agree: ag / tot });
    }
    M.icmLookahead = rows;
    console.log('   ' + rows.map(r => r.miss ? `${r.label}: no spot` : `${r.label} ${r.eff.toFixed(1)}bb: lookahead shoves ${pc(r.look)}, solved ${pc(r.ref)}, same choice ${pc(r.agree)}`).join('\n   '));
    ok(rows.every(r => !r.miss && r.agree >= 0.93 && Math.abs(r.look - r.ref) <= 0.08),
      `7 ICM lookahead: shoves within 8 points of the solved game and makes its choice for at least 93% of hands on the bubble at 7bb, a final table at 14bb and an early stage with antes`);
  }
}

console.log(`\n${pass} passed, ${fail} failed${known.length ? `, ${known.length} known` : ''} (${lap()})`);
if (fail) { console.log('Failures:'); for (const f of failed) console.log('  - ' + f.slice(0, 260)); }
if (known.length) { console.log('Known, accepted by decision:'); for (const f of known) console.log('  - ' + f.slice(0, 300)); }
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ pass, fail, failed, known, metrics: M }, null, 1));
process.exitCode = fail ? 1 : 0;
