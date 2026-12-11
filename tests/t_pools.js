/* Wave 1.2: real-world bot pools (pools.js): definitions, seating, BK.run allow-list, pool stakes in the chips
   display, the units() guard for HTML, and the by-pool summary.   node tests/t_pools.js */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const D = path.join(__dirname, '..', 'public');
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'elo', 'pools'].forEach(f => require(path.join(D, 'js', f + '.js')));
const PT = globalThis.PT; PT.initStrategy();
const P = PT.POOLS, E = PT.ELO;
let pass = 0, fail = 0; const failed = [];
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const T0 = Date.now(), J = x => JSON.parse(JSON.stringify(x));
const app = fs.readFileSync(path.join(D, 'js', 'app.js'), 'utf8'), views = fs.readFileSync(path.join(D, 'js', 'views.js'), 'utf8');
const grab = (src, re) => (src.match(re) || [''])[0];
const OPPS = vm.runInNewContext(grab(views, /const OPP = .*;/) + '\nOPP', {}).map(o => o[0]);

/* ---------- 1. Definitions ---------- */
{
  ok(P.LIST.map(p => p.id).join() === 'home,casino12,nl25,mtt_bubble', '1 four pools: home, casino12, nl25, mtt_bubble');
  for (const p of P.LIST) {
    const w = Object.values(p.mix).reduce((a, b) => a + b, 0);
    const types = Object.keys(p.mix).every(t => PT.TYPES[t]);
    const cash = p.kind === 'cash';
    const bounds = cash ? [2, 6, 9].includes(p.size) && p.depth >= 10 && p.depth <= 1000 && p.hands > 0 && (!p.rake || (p.rake.pct > 0 && p.rake.pct <= 0.1 && p.rake.cap >= 0 && p.rake.cap <= 50)) && p.usd > 0
      : ['sng', 'mtt'].includes(p.kind) && PT.STRUCT[p.struct] && p.size >= 2 && p.size <= 9;
    ok(Math.abs(w - 1) < 1e-9 && types && bounds && p.name && p.blurb, `1 ${p.id}: weights sum to 1, styles exist, ${cash ? `${p.size}-max ${p.depth}bb ${p.hands} hands, rake ${p.rake ? p.rake.pct * 100 + '%/' + p.rake.cap + 'bb' : 'none'}, ${p.stakes}` : `${p.kind} ${p.size} ${p.struct}`}`);
  }
  ok(P.get('nope') === null && P.get('__proto__') === null && P.get(undefined) === null && P.get('nl25').usd === 0.25, '1 get: unknown ids (and prototype keys) give null');
}

/* ---------- 2. Seating ---------- */
{
  const tally = (id, runs) => {
    const c = {}; let n = 0;
    for (let s = 1; s <= runs; s++) {
      PT.seed(s);
      const r = PT.createRun(P.runCfg(id));
      for (const p of r.players.slice(1)) { c[p.type] = (c[p.type] || 0) + 1; n++; }
    }
    return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v / n]));
  };
  for (const p of P.LIST) {
    PT.seed(11);
    const r = PT.createRun(P.runCfg(p.id)), c = r.cfg;
    const okCfg = c.pool === p.id && c.rated === true && c.exam === false && OPPS.includes(c.opp) && c.size === p.size && r.kind === p.kind &&
      (p.kind === 'cash' ? c.depth === p.depth && c.hands === p.hands && JSON.stringify(c.rake) === JSON.stringify(p.rake) && r.players[0].chips === p.depth * 100 : c.struct === p.struct);
    ok(okCfg && r.players.length === c.field && r.players.slice(1).every(q => PT.TYPES[q.type]), `2 ${p.id}: a valid run keeps the pool's settings (opp '${c.opp}' valid in OPP, rated, ${c.field} seats)`);
  }
  const f = { home: tally('home', 60), casino12: tally('casino12', 60), nl25: tally('nl25', 60), mtt_bubble: tally('mtt_bubble', 60) };
  const pct = o => Object.entries(o).map(([k, v]) => `${k} ${(v * 100).toFixed(0)}%`).join(', ');
  ok(f.nl25.reg >= 0.55, `2 25NL seats mostly regs (${pct(f.nl25)})`);
  ok((f.home.reg || 0) <= 0.2 && f.home.station + f.home.maniac >= 0.65, `2 Home Game seats mostly stations and maniacs (${pct(f.home)})`);
  ok((f.casino12.reg || 0) <= 0.2 && f.casino12.station + f.casino12.nit >= 0.65, `2 Casino $1/$2 seats mostly stations and nits (${pct(f.casino12)})`);
  ok(P.LIST.every(p => Object.entries(p.mix).every(([t, w]) => Math.abs((f[p.id][t] || 0) - w) <= 0.13)), '2 every pool seats within 13 points of its weights');
  // quota seating: every 6-max 25NL table has 3 or 4 regs; casino12 (8 opponents) always 3–4 stations
  let quota = true;
  for (let s = 1; s <= 40; s++) {
    PT.seed(s);
    const n = PT.createRun(P.runCfg('nl25')).players.filter(q => q.type === 'reg').length;
    PT.seed(s);
    const st = PT.createRun(P.runCfg('casino12')).players.filter(q => q.type === 'station').length;
    if (n < 3 || n > 4 || st < 3 || st > 4) quota = false;
  }
  ok(quota, '2 quota seating: each 25NL table seats 3–4 regs, each Casino table 3–4 stations');
  // stable for the whole run: types are set once, and a custom run draws exactly as before
  PT.seed(4); const run = PT.createRun(P.runCfg('home')), before = run.players.map(p => p.type).join();
  for (let k = 0; k < 3; k++) { const Gm = PT.runSetupHand(run); for (let g = 0; g < 400 && !Gm.over; g++) { const a = PT.stepAction(Gm); if (a) PT.act(Gm, a.i, a.kind, a.to); else { const L = PT.legal(Gm, Gm.toAct); PT.act(Gm, Gm.toAct, L.toCall ? 'call' : 'check'); } } PT.runAfterHand(run, Gm, { n: 0, loss: 0, good: 0 }); }
  ok(run.players.map(p => p.type).join() === before && run.hands === 3, '2 seat styles stay the same over the run');
  PT.seed(9); const a = PT.createRun({ kind: 'cash', size: 6, depth: 100, hands: 20, opp: 'mix' }), ra = PT.rnd();
  PT.seed(9); const b = PT.createRun({ kind: 'cash', size: 6, depth: 100, hands: 20, opp: 'mix', pool: 'bogus' }), rb = PT.rnd();
  ok(ra === rb && a.players.map(p => p.type).join() === b.players.map(p => p.type).join(), '2 custom runs (and unknown pools) seat and draw exactly as before');
}

/* ---------- 3. BK.run allow-list ---------- */
{
  const end = 'return { hand, run };\n})();', i0 = views.indexOf('const BK = (() => {'), i1 = views.indexOf(end);
  const BK = vm.runInNewContext([grab(app, /const VRANK = .*;/), grab(app, /const KIND = .*;/), grab(app, /const DRILL = .*;/), grab(views, /const OPP = .*;/), views.slice(i0, i1 + end.length), 'BK'].join('\n'), { PT, Date, Math, JSON, Number, Set, Object, Array, String, RegExp, isFinite, parseInt });
  PT.seed(2);
  const r = PT.createRun(P.runCfg('casino12')), back = BK.run(J(r));
  ok(back.cfg.pool === 'casino12' && back.cfg.rated === true && JSON.stringify(back.cfg.rake) === JSON.stringify({ pct: 0.1, cap: 3 }) && back.cfg.size === 9 && back.status === 'live', '3 BK.run keeps cfg.pool with the pool settings (a live pool run stays resumable)');
  const bad = J(r); bad.cfg.pool = 'high_roller';
  const bad2 = J(r); bad2.cfg.pool = { id: 'nl25' };
  ok(!('pool' in BK.run(bad).cfg) && !('pool' in BK.run(bad2).cfg) && BK.run(bad).cfg.size === 9, '3 unknown or malformed pool ids are dropped; the run imports as custom');
  const legacy = J(r); delete legacy.cfg.pool; delete legacy.cfg.rated;
  ok(!('pool' in BK.run(legacy).cfg) && BK.run(legacy).cfg.rated === undefined && BK.run(legacy).kind === 'cash', '3 legacy runs import unchanged');
  PT.seed(3); const t = PT.createRun(P.runCfg('mtt_bubble'));
  ok(BK.run(J(t)).cfg.pool === 'mtt_bubble' && BK.run(J(t)).cfg.struct === 'turbo', '3 the MTT Bubble pool round-trips');
}

/* ---------- 4. Stakes and the units() guard ---------- */
{
  const ctx = id => ({ unit: 'chips', cash: true, usd: P.usdOf({ cfg: { pool: id } }) });
  const got = [E.money(100, ctx('nl25')), E.money(1, ctx('nl25')), E.money(2.5, ctx('nl25')), E.money(100, ctx('home')), E.money(1, ctx('home')), E.money(0.5, ctx('home')), E.money(100, ctx('casino12')), E.money(1, ctx('casino12')), E.money(100, ctx(null)), E.money(100, ctx('bogus'))];
  ok(got.join(' | ') === '$25 | $0.25 | $0.63 | $100 | $1 | $0.50 | $200 | $2 | $200 | $200', `4 pool stakes: ${got.join(' | ')}`);
  ok(E.money(100, { unit: 'bb', cash: true, usd: 0.25 }, true) === '100bb', '4 bb mode ignores the stake');
  const c = ctx('nl25');
  const html = '<div data-id="h_12bb" title="pot 4bb"><b>Pot 4bb</b> call 2bb<textarea id="aNote">called 5bb, 3.5bb river</textarea><span>won 10bb</span></div>';
  const out = E.units(html, c);
  ok(out === '<div data-id="h_12bb" title="pot 4bb"><b>Pot $1</b> call $0.50<textarea id="aNote">called 5bb, 3.5bb river</textarea><span>won $2.50</span></div>', `4 units() converts text only: attributes and <textarea> notes stay as written`);
  ok(E.units('Raise to 7.5bb', c) === 'Raise to $1.88' && E.units('<!-- 3bb --><i>3bb</i>', c) === '<!-- 3bb --><i>$0.75</i>', '4 plain text and comments');
  ok(/usd: PT\.POOLS \? PT\.POOLS\.usdOf\(run\) : 2/.test(app) && /usd: PT\.POOLS\.usdOf\(run\)/.test(views), '4 the table, review and cash report read the pool stake');
}

/* ---------- 5. By-pool summary ---------- */
{
  const mk = (id, pool, kind, o) => Object.assign({ typ: 'run', id, kind, cfg: Object.assign({ kind }, pool ? { pool } : {}), hands: 0, heroNet: 0, prize: 0, stats: { nDec: 0, loss: 0, good: 0 } }, o);
  const runs = [mk('a', 'nl25', 'cash', { hands: 20, heroNet: 5, stats: { nDec: 30, loss: 6, good: 20 } }), mk('b', 'nl25', 'cash', { hands: 10, heroNet: -2, stats: { nDec: 10, loss: 4, good: 5 } }),
    mk('c', 'mtt_bubble', 'sng', { hands: 50, prize: 0.3, stats: { nDec: 40, loss: 8, good: 30 } }), mk('d', 'mtt_bubble', 'sng', { hands: 30, prize: 0, stats: { nDec: 20, loss: 2, good: 15 } }),
    mk('e', null, 'cash', { hands: 7, heroNet: 1, stats: { nDec: 9, loss: 0.9, good: 8 } }), mk('f', 'gone', 'cash', { hands: 3, heroNet: 0, stats: { nDec: 1, loss: 0.1, good: 1 } })];
  const ex = { v: 'inacc', loss: 0.5, g: { idx: 2, best: 1, potBB: 12, opts: [{ label: 'Fold', kind: 'fold', ev: 0, act: 0 }, { label: 'Call', kind: 'call', ev: 1, act: 1 }, { label: 'Raise', kind: 'raise', ev: 0.5, act: 2 }], exploit: { label: 'Raise', gain: 1, lossAct: 0 } } };
  const plain = { v: 'best', loss: 0, g: { idx: 1, best: 1, potBB: 12, opts: [{ label: 'Fold', kind: 'fold', ev: 0, act: null }, { label: 'Call', kind: 'call', ev: 1, act: null }] } };
  const hands = [{ id: 'h1', run: 'a', dec: [ex, plain] }, { id: 'h2', run: 'b', dec: [ex] }, { id: 'h3', run: 'e', dec: [ex] }, { id: 'h4', dec: [ex] }];
  const S = P.summary(runs, hands), by = Object.fromEntries(S.map(x => [x.id, x]));
  ok(S.map(x => x.id).join() === 'nl25,mtt_bubble,custom', '5 rows in pool order, unknown pools counted as custom');
  ok(by.nl25.runs === 2 && by.nl25.hands === 30 && Math.abs(by.nl25.perDec - 0.25) < 1e-9 && by.nl25.net === 3 && by.nl25.exploits === 2 && by.nl25.itmRate === null, `5 25NL: 2 runs, 30 hands, 0.25bb per decision, +3bb, 2 exploits`);
  ok(by.mtt_bubble.tour === 2 && by.mtt_bubble.itm === 1 && Math.abs(by.mtt_bubble.perDec - 10 / 60) < 1e-9 && by.mtt_bubble.cash === 0, '5 MTT Bubble: 1 of 2 in the money');
  ok(by.custom.runs === 2 && by.custom.hands === 10 && by.custom.exploits === 1 && Math.abs(by.custom.net - 1) < 1e-9, '5 custom: the plain run and the unknown pool; spot hands are left out');
  ok(P.summary([], []).length === 0 && P.summary(null, null).length === 0, '5 empty input');
}

console.log(`\n${pass} passed, ${fail} failed (${((Date.now() - T0) / 1000).toFixed(1)}s)`);
if (fail) { console.log('Failures:'); for (const f of failed) console.log('  - ' + f.slice(0, 220)); }
process.exitCode = fail ? 1 : 0;
