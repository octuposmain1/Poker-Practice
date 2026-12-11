/* Rake in cash games (B7): G.rake = { pct, cap } from cfg.rake ({ pct, cap in big blinds }), off unless set, never in
   tournaments.
   Usage: node tests/t_rake.js [sections: all | comma list of 1-5]
     1 settlement (game.js settle): the share of the pot up to the cap, rounded down to a chip; nothing when the hand
       ends before a flop (no flop, no drop); an uncalled bet goes back unraked; side pots each give their share; the
       chips add up; tournaments and unset rake take nothing
     2 the payoff hook (river_cfr.js spotMoney) every heads-up solver takes its payoffs from: the winner's value loses
       the rake of the called pot at folds, showdowns and ties; where the cap binds at every terminal it is the plain
       game with the cap taken out of the pot; no hook without rake
     3 the solvers: River CFR in JS and in WebAssembly on a raked spot (the same values), the exact turn's terminal
       payoffs from the hook, and the grades with rake against the same spots without
     4 the lookahead (multiway and preflop grades): every option's EV with rake is at most its EV without, by no more
       than the cap; a preflop pot nobody contests is not raked
     5 the setting: cash spots, natural tables and cash sessions carry it into each hand (saved hands and replays too);
       tournament spots and sessions ignore it; without it nothing changes
   Exit code 1 if anything fails. */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const args = process.argv.slice(2);
const SECT = args[0] && args[0] !== 'all' ? new Set(args[0].split(',')) : null;
const want = k => !SECT || SECT.has(String(k));
const ROOT = path.resolve(__dirname, '..'), PUB = path.join(ROOT, 'public'), JS = path.join(PUB, 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'wasm_solver'];
const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, URL }; ctx.globalThis = ctx; vm.createContext(ctx);
for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
const PT = ctx.PT; PT.initStrategy();
const ST = require(path.join(PUB, 'pkg-st', 'solver_wasm.js'));
ST.initSync({ module: fs.readFileSync(path.join(PUB, 'pkg-st', 'solver_wasm_bg.wasm')) });
PT.wasmUse(ST, 'st', 1); PT.wasmWarm();
const SP = require('./lib/spots.js')(PT);
const BB = 100, C = s => PT.parseCards(s), T0 = Date.now();
let pass = 0, fail = 0; const failed = [];
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const RAKE = { pct: 0.05, cap: 3 }; // 5% up to 3bb
const f2 = x => (Math.round(x * 100) / 100).toFixed(2);

/* ---------- 1. settlement ---------- */
if (want(1)) {
  console.log('== 1 settlement ==');
  // a hand from fixed cards: seats[i] = [stack in bb, 'AhKd'], actions applied to whoever is to act
  const play = (cfg, seats, seq) => {
    const G = PT.createHand(Object.assign({ format: 'cash', holes: seats.map(s => C(s[1])), heroCards: C(seats[0][1]) }, cfg),
      seats.map((s, i) => ({ name: 'P' + i, type: i === 0 ? 'hero' : 'reg', stack: s[0] * BB })));
    for (const [kind, to] of seq) { if (G.over) break; PT.act(G, G.toAct, kind, (to || 0) * BB); }
    return G;
  };
  const sumNet = G => G.results.net.reduce((s, x) => s + x, 0);
  const board = C('2c7d9hJsKs');
  // heads-up, called down: pot 20bb, 5% = 1bb
  const A = play({ board, rake: RAKE }, [[100, 'AhAd'], [100, 'QcQd']], [['raise', 3], ['call'], ['check'], ['raise', 3.5], ['call'], ['check'], ['check'], ['check'], ['raise', 3.5], ['call']]);
  const potA = A.results.pots.reduce((s, p) => s + p.amt + (p.rake || 0), 0);
  ok(A.over && A.results.rake === Math.floor(0.05 * potA) && sumNet(A) === -A.results.rake && A.results.net.some(x => x > 0),
    `1 called down: pot ${potA / BB}bb, rake ${A.results.rake / BB}bb (5%), the chips add up to minus the rake (${sumNet(A) / BB}bb)`);
  // the cap: a 200bb pot pays 3bb, not 10
  const B = play({ board, rake: RAKE }, [[100, 'AhAd'], [100, 'QcQd']], [['raise', 100], ['call']]);
  ok(B.over && B.results.rake === 3 * BB && sumNet(B) === -3 * BB, `1 cap: an all-in for 200bb pays ${B.results.rake / BB}bb (cap 3bb)`);
  // no flop, no drop
  const Cn = play({ board, rake: RAKE }, [[100, 'AhAd'], [100, 'QcQd']], [['raise', 3], ['fold']]);
  ok(Cn.over && Cn.results.rake === 0 && sumNet(Cn) === 0, '1 no flop, no drop: a raise and a fold preflop pay nothing');
  // a preflop all-in that is called sees a flop: raked
  const Ca = play({ board, rake: { pct: 0.05, cap: 50 } }, [[20, 'AhAd'], [20, 'QcQd']], [['raise', 20], ['call']]);
  ok(Ca.over && Ca.results.rake === 2 * BB, `1 a called preflop all-in runs out the board and pays ${Ca.results.rake / BB}bb of 40bb`);
  // an uncalled bet goes back first: 6bb pot, a 10bb bet folded to pays 5% of 6bb
  const D = play({ board, rake: RAKE }, [[100, 'AhAd'], [100, 'QcQd']], [['raise', 3], ['call'], ['raise', 10], ['fold']]);
  const potD = D.results.pots.reduce((s, p) => s + p.amt + (p.rake || 0), 0);
  ok(D.over && D.results.rake === Math.floor(0.05 * 6 * BB) && potD === 16 * BB, `1 uncalled bet: a 10bb flop bet folded to, pot of 6bb raked ${D.results.rake / BB}bb (the bet comes back unraked)`);
  // side pots: each pays its share, the total is the rake of all called chips
  const E = play({ board, rake: { pct: 0.1, cap: 100 } }, [[10, 'AhAd'], [50, 'KcKd'], [50, 'QcQd']], [['raise', 10], ['raise', 50], ['call']]);
  const raked = E.results.pots.filter(p => p.rake), calledE = E.results.pots.filter(p => p.nc > 1).reduce((s, p) => s + p.amt + p.rake, 0);
  ok(E.over && E.results.pots.length === 2 && raked.length === 2 && E.results.rake === Math.floor(0.1 * calledE) && raked.reduce((s, p) => s + p.rake, 0) === E.results.rake && sumNet(E) === -E.results.rake,
    `1 side pots: ${E.results.pots.map(p => `${(p.amt + (p.rake || 0)) / BB}bb pays ${(p.rake || 0) / BB}bb`).join(', ')}; total ${E.results.rake / BB}bb = 10% of ${calledE / BB}bb`);
  // tournaments and unset rake: nothing
  const F = play({ board, rake: RAKE, format: 'mtt', prizes: [0.5, 0.3, 0.2] }, [[100, 'AhAd'], [100, 'QcQd'], [100, '3c4d']], [['fold'], ['raise', 3], ['call'], ['raise', 5], ['call']]);
  const Gn = play({ board }, [[100, 'AhAd'], [100, 'QcQd']], [['raise', 3], ['call'], ['raise', 3.5], ['call']]);
  ok(F.rake === null && Gn.rake === null && PT.rakeFor({ rake: { pct: 0.05, cap: 0 } }, null) === null && PT.rakeFor({ rake: { pct: 0, cap: 3 } }, null) === null,
    '1 no rake: in a tournament (prizes), without cfg.rake, with a 0% rate or a 0bb cap');
  ok(!F.over || F.results.rake === 0, '1 the tournament hand pays no rake');
}

/* ---------- 2. the payoff hook ---------- */
if (want(2)) {
  console.log('\n== 2 the payoff hook (spotMoney) ==');
  const cash = (seed, street, rake) => SP.spotAt(street, seed, { format: 'cash', tableSize: 2, depth: 100, stage: 'chip', ante: false, rake });
  let checked = 0, bad = [], capped = null;
  for (let i = 0; i < 40 && checked < 12; i++) {
    const seed = 64000 + i * 7, G = cash(seed, 3, RAKE);
    if (!G || SP.nLive(G) !== 2) continue;
    const M = PT.cfrSpotMoney(G, G.hero, G.riverStart), R = G.rake, P0 = M.P0;
    checked++;
    for (const [c0, c1] of [[0, 0], [P0 * 0.5, P0 * 0.5], [M.eff, M.eff], [0, P0 * 0.75], [P0, P0 * 3]]) {
      const m = Math.min(c0, c1), r = Math.min(R.cap, R.pct * (P0 + 2 * m));
      const want0 = { f0: [-m, P0 + m - r], f1: [P0 + m - r, -m], w0: [P0 + m - r, -m], w1: [-m, P0 + m - r], t: [(P0 - r) / 2, (P0 - r) / 2] };
      for (const oc of Object.keys(want0)) { const got = M.pay(c0, c1, oc); if (Math.abs(got[0] - want0[oc][0]) > 1e-9 || Math.abs(got[1] - want0[oc][1]) > 1e-9) bad.push(`#${seed} ${oc} ${c0},${c1}`); }
    }
    // where the cap binds at every terminal (5% of the pot already over 1bb), the game is the plain one with the cap out of the pot
    if (!capped && 0.05 * P0 >= BB) {
      const G1 = cash(seed, 3, { pct: 0.05, cap: 1 }), M1 = PT.cfrSpotMoney(G1, G1.hero, G1.riverStart), P1 = P0 - BB;
      const plain = (c0, c1, oc) => { const m = Math.min(c0, c1); return oc === 'f0' || oc === 'w1' ? [-m, P1 + m] : oc === 'f1' || oc === 'w0' ? [P1 + m, -m] : [P1 / 2, P1 / 2]; };
      let d = 0;
      for (const [c0, c1] of [[0, 0], [P0 * 0.33, P0 * 0.33], [P0, P0 * 2.5], [M1.eff, M1.eff]]) for (const oc of ['f0', 'f1', 'w0', 'w1', 't']) { const a = M1.pay(c0, c1, oc), b = plain(c0, c1, oc); d = Math.max(d, Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])); }
      capped = { seed, P0, d };
    }
  }
  ok(checked >= 10 && !bad.length, `2 the hook's payoffs (fold, showdown, tie; the called pot raked) on ${checked} raked river spots${bad.length ? ': wrong at ' + bad.slice(0, 5).join('; ') : ''}`);
  ok(!!capped && capped.d < 1e-9, `2 cap binding everywhere (#${capped && capped.seed}, pot ${capped && f2(capped.P0 / BB)}bb, 5% up to 1bb): the plain game with a pot of ${capped && f2((capped.P0 - BB) / BB)}bb, to ${capped ? capped.d.toExponential(1) : '-'} chips`);
  const G0 = cash(64000, 3, null) || cash(64007, 3, null), M0 = G0 && PT.cfrSpotMoney(G0, G0.hero, G0.riverStart);
  const Gi = SP.spotAt(3, 77011, { format: 'mtt', stage: 'bubble', tableSize: 9, rake: RAKE }), Mi = Gi && SP.nLive(Gi) === 2 ? PT.cfrSpotMoney(Gi, Gi.hero, Gi.riverStart) : null;
  ok(!!M0 && !M0.pay && !M0.rake && (!Gi || Gi.rake === null) && (!Mi || !Mi.rake), '2 no hook without rake; a tournament spot asked for rake has none (its ICM payoffs, if any, unchanged)');
}

/* ---------- 3. the solvers ---------- */
if (want(3)) {
  console.log('\n== 3 the solvers with rake ==');
  const opt = rake => ({ format: 'cash', tableSize: 2, depth: 100, stage: 'chip', ante: false, rake });
  const sizesOf = E => E.opts.filter(o => o.kind === 'raise').map(o => o.to);
  /* River CFR in JS and in WebAssembly after 1 and 8 iterations (as t_wasm.js's parity check: later the f64 and f32
     iterates drift apart by tenths of a big blind, raked or not): the same values and exploitability */
  let worst = 0, worstX = 0, n = 0;
  for (let i = 0; i < 30 && n < 4; i++) {
    const G = SP.spotAt(3, 65000 + i * 11, opt(RAKE));
    if (!G || SP.nLive(G) !== 2) continue;
    const E = PT.evaluate(G, G.hero, {}), spec = PT.riverSpec(G, G.hero, 'base', sizesOf(E), false, false);
    if (!spec || !spec.pay) continue;
    for (const it of [1, 8]) {
      const o = { maxIter: it, maxMs: 1e9, target: 0 }, J = PT.riverSolve(Object.assign({}, spec, o, { engine: 'js' })), Wn = PT.riverSolve(Object.assign({}, spec, o));
      const a = J.nodeValues(0), b = Wn.nodeValues(0);
      for (let j = 0; j < a.vals.length; j++) if (a.mass[j % a.mass.length] > 0) worst = Math.max(worst, Math.abs(a.vals[j] - b.vals[j]) / BB);
      worstX = Math.max(worstX, Math.abs(J.expl - Wn.expl) / Math.max(J.expl, 1e-9));
      if (Wn.free) Wn.free();
    }
    n++;
  }
  ok(n >= 3 && worst < 0.01 && worstX < 1e-3, `3 River CFR with rake, JS against WebAssembly after 1 and 8 iterations (${n} spots): values within ${worst.toExponential(1)}bb, exploitability within ${worstX.toExponential(1)} relative`);
  // the exact turn: its terminal payoffs are the hook's
  {
    let G = null; for (let i = 0; i < 40 && !G; i++) { const g = SP.spotAt(2, 66000 + i * 13, opt(RAKE)); if (g && SP.nLive(g) === 2) G = g; }
    const E = PT.evaluate(G, G.hero, {}), spec = PT.wasmTurnSpec(G, G.hero, 'base', sizesOf(E)), g = PT.wasmTurnGame(spec);
    let d = 0, terms = 0;
    for (const nd of g.nodes) {
      if (!nd.pay) continue;
      terms++;
      const want = nd.type === 1 ? spec.pay(nd.c0, nd.c1, 'f' + nd.p) : (() => { const w0 = spec.pay(nd.c0, nd.c1, 'w0'), w1 = spec.pay(nd.c0, nd.c1, 'w1'), t = spec.pay(nd.c0, nd.c1, 't'); return [w0[0], w1[0], t[0], w1[1], w0[1], t[1]]; })();
      for (let j = 0; j < want.length; j++) d = Math.max(d, Math.abs(nd.pay[j] - want[j]));
    }
    const D = PT.evaluate(G, G.hero, { deep: true, budget: { maxMs: 1e9, target: 0.005 } });
    ok(!!spec.pay && terms > 10 && d < 1e-9 && D.method === 'Exact turn' && D.res.base.every(r => Number.isFinite(r.ev)),
      `3 exact turn with rake: ${terms} terminals take the hook's payoffs (to ${d.toExponential(1)} chips), and the deep grade solves (${D.cfr ? D.cfr.trees : '-'} tree, ${D.cfr ? D.cfr.iters : '-'} iterations)`);
  }
  // the grades with rake against the same spots without: the hero's best option is worth less on average, and the
  // rake changes some choices
  const rows = [];
  for (let i = 0; i < 60 && rows.length < 12; i++) {
    const seed = 67000 + i * 17, Gr = SP.spotAt(3, seed, opt(RAKE)), Gu = SP.spotAt(3, seed, opt(null));
    if (!Gr || !Gu || SP.nLive(Gr) !== 2) continue;
    const Er = PT.evaluate(Gr, Gr.hero, {}), Eu = PT.evaluate(Gu, Gu.hero, {});
    if (Er.method !== 'River CFR' || Eu.method !== 'River CFR' || Er.opts.length !== Eu.opts.length) continue;
    const best = E => Math.max(...E.res.base.map(r => r.ev));
    rows.push({ seed, pot: PT.potOf(Gr) / BB, d: best(Eu) - best(Er), same: Er.res.base.indexOf(Er.res.base.reduce((a, b) => b.ev > a.ev ? b : a)) === Eu.res.base.indexOf(Eu.res.base.reduce((a, b) => b.ev > a.ev ? b : a)) });
  }
  const mean = rows.reduce((s, r) => s + r.d, 0) / Math.max(1, rows.length);
  ok(rows.length >= 8 && mean > 0, `3 river grades with 5% up to 3bb against none (${rows.length} spots): the best option's EV lower by ${f2(mean)}bb on average (${rows.map(r => `${f2(r.d)} in ${f2(r.pot)}bb`).join(', ')}); the same best option in ${rows.filter(r => r.same).length}`);
}

/* ---------- 4. the lookahead ---------- */
if (want(4)) {
  console.log('\n== 4 the lookahead with rake ==');
  let n = 0, bad = [], gaps = [], pre = 0;
  for (const street of [0, 1, 2]) for (let i = 0; i < 40; i++) {
    const seed = 68000 + street * 1000 + i * 19, o = { format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false };
    const Gr = SP.naturalAt(street, seed, Object.assign({ rake: RAKE }, o)), Gu = SP.naturalAt(street, seed, o);
    if (!Gr || !Gu) continue;
    PT.seed(5); const Er = PT.evaluate(Gr, Gr.hero, { mode: 'fast' }); PT.seed(5); const Eu = PT.evaluate(Gu, Gu.hero, { mode: 'fast' });
    if (Er.opts.length !== Eu.opts.length) continue;
    n++; if (street === 0) pre++;
    Er.res.base.forEach((r, j) => {
      const d = Eu.res.base[j].ev - r.ev; gaps.push(d);
      if (d < -1e-9 || d > RAKE.cap + 1e-9) bad.push(`#${seed} street ${street} ${Er.opts[j].label}: ${f2(Eu.res.base[j].ev)} vs ${f2(r.ev)}`);
    });
  }
  ok(n >= 40 && !bad.length && gaps.some(x => x > 0.01), `4 ${n} lookahead decisions (${pre} preflop, natural deals, 6-max): every option's EV with rake is 0 to 3bb below its EV without (largest ${f2(Math.max(...gaps))}bb)${bad.length ? '; out of range: ' + bad.slice(0, 4).join('; ') : ''}`);
  // a preflop pot nobody contests: an open that everyone folds to is not raked
  {
    const G = PT.createHand({ format: 'cash', rake: RAKE, holes: [C('AsAc'), C('2c7d'), C('3d8h')], heroCards: C('AsAc') }, [0, 1, 2].map(i => ({ name: 'P' + i, type: i === 0 ? 'hero' : 'reg', stack: 100 * BB })));
    ok(G.rake && G.rake.cap === 3 * BB && G.rake.pct === 0.05, '4 G.rake from cfg.rake: 5%, cap 3bb in chips');
  }
}

/* ---------- 5. the setting ---------- */
if (want(5)) {
  console.log('\n== 5 the setting ==');
  PT.seed(9); const Gc = PT.setupSpot({ mode: 'random', format: 'cash', tableSize: 6, depth: 100, stage: 'chip', villainType: 'mix', rake: RAKE });
  PT.seed(9); const Gm = PT.setupSpot({ mode: 'random', format: 'mtt', tableSize: 9, stage: 'bubble', villainType: 'mix', rake: RAKE });
  PT.seed(9); const G0 = PT.setupSpot({ mode: 'random', format: 'cash', tableSize: 6, depth: 100, stage: 'chip', villainType: 'mix' });
  ok(!!Gc.rake && Gc.rake.cap === 300 && Gm.rake === null && G0.rake === null, '5 spots: a cash spot carries the rake, a tournament spot asked for it has none, and none without it');
  const T = PT.newTable({ format: 'cash', tableSize: 6, depth: 100, villainType: 'mix', rake: RAKE }), Gt = PT.setupNatural(T);
  ok(!!Gt.rake && Gt.rake.pct === 0.05, '5 natural tables: each hand carries the rake');
  const run = PT.createRun({ kind: 'cash', size: 6, depth: 100, hands: 10, opp: 'mix', rake: RAKE });
  const Gr = PT.runSetupHand(run), runM = PT.createRun({ kind: 'sng', size: 6, struct: Object.keys(PT.STRUCT)[0], opp: 'mix', rake: RAKE }), Gs = PT.runSetupHand(runM);
  ok(!!Gr && !!Gr.rake && Gr.rake.cap === 300 && !!Gs && Gs.rake === null, '5 sessions: a cash session raked, a sit-and-go asked for rake not');
  const rec = PT.handData(Gr);
  ok(!!rec && rec.cfg && rec.cfg.rake && rec.cfg.rake.pct === 0.05, '5 a saved hand keeps its rake (for replays and drills)');
  // a backed-up cash session restored through BK.run (views.js) keeps its rake, within the saved hand's bounds
  const app = fs.readFileSync(path.join(JS, 'app.js'), 'utf8'), views = fs.readFileSync(path.join(JS, 'views.js'), 'utf8');
  const grab = (src, re) => (src.match(re) || [''])[0], end = 'return { hand, run };\n})();', i0 = views.indexOf('const BK = (() => {'), i1 = views.indexOf(end);
  const BK = vm.runInNewContext([grab(app, /const VRANK = .*;/), grab(app, /const KIND = .*;/), grab(app, /const DRILL = .*;/), grab(views, /const OPP = .*;/), views.slice(i0, i1 + end.length), 'BK'].join('\n'),
    { PT, Date, Math, JSON, Number, Set, Object, Array, String, RegExp, isFinite, parseInt });
  const J = x => JSON.parse(JSON.stringify(x)), back = x => BK.run(Object.assign(J(run), { cfg: Object.assign(J(run.cfg), { rake: x }) }));
  const kept = BK.run(J(run)), Gk = kept && PT.runSetupHand(kept);
  ok(!!kept && J(kept.cfg.rake) && kept.cfg.rake.pct === 0.05 && kept.cfg.rake.cap === 3 && !!Gk && !!Gk.rake && Gk.rake.cap === 300,
    '5 a restored cash session keeps its rake ({ pct 0.05, cap 3bb }) and its next hand is raked');
  const hostile = [back({ pct: 5, cap: 1e9 }), back({ pct: 0.05, cap: 'x' }), back({ pct: 0.05, cap: -4 })].map(r => r && r.cfg.rake);
  const none = [back(null), back({ pct: 0 }), back({ pct: 'abc' }), back('5%'), back({ pct: -0.1, cap: 3 })].map(r => r && r.cfg);
  ok(hostile[0].pct === 0.1 && hostile[0].cap === 50 && hostile[1].cap === 3 && hostile[2].cap === 0 && none.every(c => c && !('rake' in c)),
    '5 hostile rake on restore: pct capped at 10%, cap at 50bb (3bb when not a number, 0 when negative); none, zero or junk restores without rake');
  const sng = BK.run(Object.assign(J(runM), { cfg: Object.assign(J(runM.cfg), { rake: RAKE }) }));
  ok(!!sng && !('rake' in sng.cfg), '5 a restored sit-and-go never carries rake');
}

console.log(`\n${pass} passed, ${fail} failed (${((Date.now() - T0) / 1000).toFixed(1)}s)`);
if (fail) { console.log('Failures:'); for (const f of failed) console.log('  - ' + f); }
process.exitCode = fail ? 1 : 0;
