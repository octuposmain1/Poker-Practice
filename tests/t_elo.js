/* Wave 1.1: decision Elo (elo.js), the permanent ledger, move glyphs and takeaways, rated filtering, backup
   allow-lists for the new fields, display units, dual-curve paths and retrying a spot with PT.drillHand.
   node tests/t_elo.js */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const D = path.join(__dirname, '..', 'public');
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'elo'].forEach(f => require(path.join(D, 'js', f + '.js')));
const PT = globalThis.PT; PT.initStrategy();
const E = PT.ELO;
let pass = 0, fail = 0; const failed = [];
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const T0 = Date.now();
const J = x => JSON.parse(JSON.stringify(x));

/* A live decision (gradeOf shape) and its saved form (packDec with a slimD-like g) */
function live(o) {
  const opts = o.opts.map(x => Object.assign({ pf: 0, share: 0, R: 1, custom: false, act: null }, x));
  return { v: o.v || 'best', loss: o.loss || 0, idx: o.idx, best: o.best, opts, potBB: o.pot || 10, street: o.st || 1, ctx: o.ctx || 'Flop: facing a bet', err: o.err || null, exploit: o.exploit || null };
}
function packed(d) {
  return { ctx: d.ctx, err: d.err, loss: d.loss, pot: d.potBB, st: d.street, v: d.v, ch: d.opts[d.idx].label, best: d.opts[d.best].label, hi: 3,
    g: { v: d.v, loss: d.loss, idx: d.idx, best: d.best, potBB: d.potBB, street: d.street, ctx: d.ctx, err: d.err, exploit: d.exploit, opts: J(d.opts) } };
}
const three = (ev, act) => [{ label: 'Fold', kind: 'fold', ev: ev[0], act: act ? act[0] : null }, { label: 'Call 2bb', kind: 'call', ev: ev[1], act: act ? act[1] : null }, { label: 'Raise to 7bb', kind: 'raise', to: 700, ev: ev[2], act: act ? act[2] : null }];

/* ---------- 1. Scoring ---------- */
{
  // GTO-optimal (call), while raising exploits the table by 1bb: never loses rating, at any rating
  const d = live({ opts: three([0, 1, 0.5], [0, 1, 2]), idx: 1, best: 1, loss: 0, pot: 12, exploit: { label: 'Raise to 7bb', gain: 1, lossAct: 1 } });
  const x = E.inputs(d);
  ok(x[0] === 0 && x[1] === 1 && x[3] === 0, `1 GTO line with an exploit available: lb 0, la ${x[1]}, no bonus`);
  ok([600, 1000, 1500, 2500, 4000].every(R => E.delta(R, 10, ...x) >= 0) && [600, 4000].every(R => E.delta(R, 500, ...x) >= 0), '1 GTO floor: the optimal decision never loses rating (ratings 600–4000, provisional and settled)');
  // the exploit taken: raise loses 0.5bb balanced but is the best line against these opponents by 1bb
  const ex = live({ opts: three([0, 1, 0.5], [0, 1, 2]), idx: 2, best: 1, loss: 0.5, v: 'inacc', pot: 12, exploit: { label: 'Raise to 7bb', gain: 1, lossAct: 0 } });
  const xe = E.inputs(ex), plain = E.delta(1000, 10, xe[0], xe[1], xe[2], 0);
  ok(xe[1] === 0 && xe[3] === 1 && E.delta(1000, 10, ...xe) > plain && E.delta(1000, 10, ...xe) - plain <= 4 + 1e-9, `1 captured exploit: bonus ${(E.delta(1000, 10, ...xe) - plain).toFixed(2)} (bounded by 4)`);
  ok(E.glyph(ex).g === '!!' && ex.v === 'inacc', '1 the exploit shows !! and its stored verdict stays inacc');
  ok(E.delta(1500, 10, ...xe) > 0, '1 the exploit gains rating even at 1500');
  // vs. Table credit without a bonus: the chosen line is the table's best (la 0) but the gain is under 0.15bb
  const small = live({ opts: three([0, 1, 0.9], [0, 1, 1.1]), idx: 2, best: 1, loss: 0.1, v: 'inacc', pot: 2, exploit: null });
  const xs = E.inputs(small), noAct = live({ opts: three([0, 1, 0.9]), idx: 2, best: 1, loss: 0.1, v: 'inacc', pot: 2 });
  ok(xs[1] === 0 && xs[3] === 0 && E.delta(1000, 10, ...xs) > E.delta(1000, 10, ...E.inputs(noAct)), '1 vs. Table EV credit: a valid table exploit is not penalised like the same play without act EVs');
  // guards: a missing act on a comparable option, or a custom chosen size without act, falls back to balanced EV
  const miss = live({ opts: [{ label: 'Fold', kind: 'fold', ev: 0, act: 0 }, { label: 'Call 2bb', kind: 'call', ev: 1, act: null }], idx: 0, best: 1, loss: 1, v: 'mistake', pot: 6 });
  ok(E.actLoss(E.norm(miss)) === null && E.inputs(miss)[1] === null, '1 act guard: one comparable option without act → balanced loss only');
  const cus = live({ opts: three([0, 1, 0.5], [0, 1, 2]).concat([{ label: 'Raise to 9bb', kind: 'raise', to: 900, ev: 0.2, act: null, custom: true }]), idx: 1, best: 1, loss: 0, pot: 12 });
  ok(E.actLoss(E.norm(cus)) === 1, '1 act guard: unchosen custom sizes (no act) are left out of the comparison');
  // lucky punt: a 10bb blunder in a 20bb pot loses rating whatever the result
  const punt = live({ opts: three([0, -10, -12]), idx: 1, best: 0, loss: 10, v: 'blunder', pot: 20, err: 'Calling too loosely' });
  ok(E.delta(1000, 10, ...E.inputs(punt)) < 0 && E.delta(1000, 500, ...E.inputs(punt)) < 0, '1 lucky punt (−10bb blunder) loses rating');
  // a bad beat on a +EV line: the result never enters, so the same good call gains in a won or a lost hand
  const good = live({ opts: three([0, 3, 2]), idx: 1, best: 1, loss: 0, pot: 30 });
  const L1 = E.empty(), L2 = E.empty();
  E.put(L1, { id: 'won', t: 1, rated: 1, net: 40, dec: [packed(good)] }, 5); E.put(L2, { id: 'won', t: 1, rated: 1, net: -40, dec: [packed(good)] }, 5);
  ok(E.replay(L1).r === E.replay(L2).r && E.replay(L1).r > 1000, `1 bad beat on a +EV call still gains (${E.replay(L2).r.toFixed(2)}), same as when it wins`);
  ok(JSON.stringify(E.inputs(punt)) === JSON.stringify(E.inputs(packed(punt))) && JSON.stringify(E.inputs(ex)) === JSON.stringify(E.inputs(packed(ex))), '1 a live decision and its saved form score the same');
  // stability: 200 strong decisions climb steadily and stay bounded; 200 poor ones fall
  const Ls = E.empty(), Lp = E.empty();
  for (let i = 0; i < 200; i++) {
    E.put(Ls, { id: 's' + i, t: i, rated: 1, dec: [packed(i % 5 ? good : live({ opts: three([0, 1, 0.8]), idx: 2, best: 1, loss: 0.2, v: 'inacc', pot: 10 }))] }, 1);
    E.put(Lp, { id: 'p' + i, t: i, rated: 1, dec: [packed(i % 5 === 0 ? good : live({ opts: three([0, 2, -3]), idx: 2, best: 1, loss: 5, v: 'blunder', pot: 10 }))] }, 1);
  }
  const rs = E.replay(Ls), rp = E.replay(Lp);
  const s50 = rs.series[49].r, s200 = rs.series[199].r;
  ok(s50 > 1000 && s200 > s50 && s200 < 2500 && rp.r < 1000, `1 strong play climbs (${s50.toFixed(0)} after 50, ${s200.toFixed(0)} after 200), poor play falls (${rp.r.toFixed(0)})`);
  ok(rs.series.every((p, i) => i === 0 || Math.abs(p.r - rs.series[i - 1].r) <= E.K1 + 4 + 1e-9), '1 no single decision moves the rating by more than K + bonus');
}

/* ---------- 2. Regrade idempotency and the permanent ledger ---------- */
{
  const quick = live({ opts: three([0, 1, 1.4]), idx: 1, best: 2, loss: 0.4, v: 'inacc', pot: 8 });
  const deep = live({ opts: three([0, 1, 0.6]), idx: 1, best: 1, loss: 0, v: 'best', pot: 8 });
  const other = live({ opts: three([0, -2, -1]), idx: 1, best: 0, loss: 2, v: 'mistake', pot: 8 });
  const mk = d1 => ({ id: 'h1', t: 100, rated: 1, dec: [packed(other), packed(d1)] });
  const A = E.empty(); E.put(A, mk(quick), 10);
  E.put(A, { id: 'h2', t: 200, rated: 1, dec: [packed(other)] }, 11);
  E.put(A, mk(deep), 12); // the deep grade of h1's second decision arrives after a later hand
  const B = E.empty(); E.put(B, { id: 'h2', t: 200, rated: 1, dec: [packed(other)] }, 11); E.put(B, mk(deep), 10);
  ok(Math.abs(E.replay(A).r - E.replay(B).r) < 1e-9 && E.replay(A).n === 3, `2 regrade: the same rating as if the deep grade had come first (${E.replay(A).r.toFixed(3)}), 3 decisions, no double count`);
  ok(E.put(A, mk(deep), 13) === false, '2 writing the same grades again changes nothing');
  const keys = Object.keys(A.e).sort().join(',');
  ok(keys === 'h1:0,h1:1,h2:0', '2 ledger keys are handId:decIdx');
  // deletes, drills and re-imports of hands never touch it: only put writes, and only for rated hands
  ok(E.put(A, { id: 'd1', t: 300, dec: [packed(other)] }, 14) === false && E.put(A, { id: 'd2', t: 300, rated: 0, dec: [packed(other)] }, 14) === false, '2 unrated hands (spots, drills, unrated runs) write nothing');
  // compaction folds the oldest entries without changing the rating
  const C = E.empty();
  for (let i = 0; i < 40; i++) E.put(C, { id: 'c' + i, t: 1000 + i, rated: 1, dec: [packed(i % 3 ? deep : other)] }, 1);
  const before = E.replay(C);
  E.compact(C, 15);
  const after = E.replay(C);
  ok(Object.keys(C.e).length === 15 && Math.abs(after.r - before.r) < 1e-9 && Math.abs(after.pk - before.pk) < 1e-9 && after.n === 40, `2 compaction: 15 entries kept, rating ${after.r.toFixed(3)} and peak unchanged, 40 decisions counted`);
  // storage and backup: sanitize drops malformed entries, merge keeps the later write per key
  const bad = { base: { r: 'x', n: -4 }, e: { 'ok:0': [1, 0.5, null, 10, 0, 5], '../x:0': [1, 0, null, 1, 0, 1], 'y:1': [1, -3, null, 1, 0, 1], 'z:2': [1, 0, 'no', 1, 0, 1], 'w:3': [1, 0, null, 1, 0] } };
  const S = E.sanitize(bad);
  ok(Object.keys(S.e).join() === 'ok:0' && S.base.r === 1000 && S.base.n === 0, '2 sanitize keeps only well-formed entries and a sane base');
  ok([null, 42, 'x', [], { e: [] }].every(x => Object.keys(E.sanitize(x).e).length === 0), '2 sanitize rejects non-objects');
  const m = E.merge({ e: { 'a:0': [1, 1, null, 10, 0, 5], 'b:0': [2, 0, null, 10, 0, 5] } }, { e: { 'a:0': [1, 0, null, 10, 0, 9], 'b:0': [2, 3, null, 10, 0, 1], 'c:0': [3, 0, null, 10, 0, 1] } });
  ok(m.e['a:0'][1] === 0 && m.e['b:0'][1] === 0 && m.e['c:0'], '2 merge: the later write wins per key, new keys are added');
  ok(JSON.stringify(E.sanitize(J(A))) === JSON.stringify(A), '2 a ledger survives JSON (storage and backup) unchanged');
}

/* ---------- 3. Rated vs. unrated, and the backup allow-lists ---------- */
{
  const app = fs.readFileSync(path.join(D, 'js', 'app.js'), 'utf8'), views = fs.readFileSync(path.join(D, 'js', 'views.js'), 'utf8');
  const grab = (src, re) => (src.match(re) || [''])[0];
  const end = 'return { hand, run };\n})();', i0 = views.indexOf('const BK = (() => {'), i1 = views.indexOf(end);
  const BK = vm.runInNewContext([grab(app, /const VRANK = .*;/), grab(app, /const KIND = .*;/), grab(app, /const DRILL = .*;/), grab(views, /const OPP = .*;/), views.slice(i0, i1 + end.length), 'BK'].join('\n'), { PT, Date, Math, JSON, Number, Set, Object, Array, String, RegExp, isFinite, parseInt });
  const run = PT.createRun({ kind: 'cash', size: 6, depth: 100, hands: 20, opp: 'mix', exam: false, rated: true });
  ok(run.cfg.rated === true && BK.run(J(run)).cfg.rated === true, '3 a rated run keeps cfg.rated through BK.run');
  const legacy = J(run); delete legacy.cfg.rated;
  ok(BK.run(legacy).cfg.rated === undefined, '3 a run saved before Elo existed imports unrated');
  const odd = J(run); odd.cfg.rated = 'yes';
  ok(BK.run(odd).cfg.rated === undefined, '3 cfg.rated must be exactly true');
  PT.seed(5);
  const G = PT.createHand({ format: 'mtt', script: null }, Array.from({ length: 6 }, (_, i) => ({ name: 'P' + i, type: i ? 'reg' : 'hero', stack: 4000 }))); PT.dealHoles(G);
  const dec = { ctx: 'Flop: facing a bet', loss: 0, st: 1, v: 'best', ch: 'Call', best: 'Call', hi: 0, g: { v: 'best', opts: [{ label: 'Call', kind: 'call', ev: 0 }], facts: { n: 6 } } };
  const rec = { id: 'h_rated', t: 5, mode: 'mtt', fmt: 'mtt', n: 6, dec: [dec], hand: J(PT.handData(G)), run: run.id, rh: 1, rated: 1, bbc: 400 };
  const back = BK.hand(J(rec));
  ok(back.rated === 1 && back.bbc === 400 && back.run === run.id, '3 BK.hand keeps rated and bbc');
  const noR = J(rec); delete noR.rated; delete noR.bbc;
  ok(!('rated' in BK.hand(noR)) && !('bbc' in BK.hand(noR)), '3 hands without them get neither');
  ok(BK.hand(Object.assign(J(rec), { bbc: 1e15 })).bbc === 1e9 && BK.hand(Object.assign(J(rec), { bbc: -3 })).bbc === 1, '3 bbc is clamped');
  ok(/elo: ELO\.L/.test(views) && /PT\.ELO\.merge\(ELO\.L, eloIn\)/.test(views), '3 backups carry the ledger and imports merge it');
  ok(/if \(rec\.rated\) eloPut\(rec\)/.test(app) && (app.match(/\) eloPut\(rec\)/g) || []).length === 2, '3 the ledger is written only from finishHand and applyDeep');
  ok(/if \(run\.cfg\.rated\) rec\.rated = 1/.test(app), '3 only hands of rated runs are marked rated (spots, drills and replays never are)');
  ok(/const hideLive = \(\) => exam\(\) \|\| \(ratedRun\(\) && !!G && !G\.over\)/.test(app) && /if \(!d \|\| hideLive\(\)\)/.test(app), '3 rated runs hide grades while the hand is in progress');
}

/* ---------- 4. Glyphs and takeaways ---------- */
{
  const mk = (v, loss, pot, extra) => live(Object.assign({ opts: three([0, 1, 1 - loss]), idx: 2, best: 1, loss, v, pot, err: v === 'best' ? null : 'Too aggressive' }, extra));
  const cases = [['best', mk('best', 0, 10), '★'], ['good', mk('inacc', 0.15, 6), '✓'], ['inacc', mk('inacc', 0.45, 6), '?!'], ['mistake', mk('mistake', 1.5, 10), '?'], ['blunder', mk('blunder', 6, 10), '??'],
    ['exploit', live({ opts: three([0, 1, 0.5], [0, 1, 2]), idx: 2, best: 1, loss: 0.5, v: 'inacc', pot: 12, exploit: { label: 'Raise to 7bb', gain: 1, lossAct: 0 } }), '!!']];
  for (const [name, d, g] of cases) {
    const v0 = d.v, t = E.takeaway(d), t2 = E.takeaway(packed(d));
    ok(E.glyph(d).g === g && E.glyph(packed(d)).g === g && d.v === v0 && t.length > 20 && t2.length > 20 && !/undefined|NaN/.test(t + t2), `4 ${name}: ${g} · "${t}"`);
  }
  ok(Object.keys(E.GLYPH).length === 6 && ['best', 'inacc', 'mistake', 'blunder'].every(v => E.glyph({ v, loss: 1, potBB: 10, opts: [] })), '4 every stored verdict maps to a glyph');
}

/* ---------- 5. Display units ---------- */
{
  const bb = { unit: 'bb' }, cash = { unit: 'chips', cash: true }, tour = { unit: 'chips', cash: false, bbc: 400 }, spot = { unit: 'chips', cash: false, bbc: null };
  const want = [[E.money(2.5, bb, true), '2.5bb'], [E.money(100, bb, true), '100bb'], [E.money(2.5, cash, true), '$5'], [E.money(1.25, cash), '$2.50'], [E.money(-3, cash), '-$6'], [E.money(1000, cash), '$2,000'],
    [E.money(2.5, tour), '1,000'], [E.money(2.5, spot), '500'], [E.money(0.23, bb, true), '0.23bb']];
  ok(want.every(([a, b]) => a === b), `5 money: ${want.map(x => x[0]).join(' | ')}`);
  const lbl = 'Raise to 7.5bb · EV −0.45bb · pot 12bb';
  ok(E.units(lbl, cash) === 'Raise to $15 · EV −$0.90 · pot $24' && E.units(lbl, tour) === 'Raise to 3,000 · EV −180 · pot 4,800' && E.units(lbl, bb) === lbl, `5 units: "${E.units(lbl, cash)}" / "${E.units(lbl, tour)}"`);
  const vals = { net: 2.5, loss: 0.45 }, copy = J(vals); E.money(vals.net, cash); E.units(String(vals.loss) + 'bb', cash);
  ok(JSON.stringify(vals) === JSON.stringify(copy), '5 formatting never changes the stored bb values');
}

/* ---------- 6. Dual curve ---------- */
{
  const noNaN = P => !/NaN|Infinity|undefined/.test(P.pa + P.pb);
  const P0 = E.dualPaths([], [], 600, 220), P1 = E.dualPaths([0], [1000], 600, 220), P2 = E.dualPaths([5, 5, 5], [1000, 1000, 1000], 600, 220);
  const a = Array.from({ length: 25 }, (_, i) => Math.sin(i) * 20 - i), b = a.map((_, i) => i < 3 ? null : 1000 + i * 3);
  const P25 = E.dualPaths(a, b, 600, 220);
  ok(P0.pa === '' && P0.pb === '' && noNaN(P1) && P1.pa.startsWith('M') && noNaN(P2) && noNaN(P25) && (P25.pa.match(/L/g) || []).length === 24 && P25.pb.startsWith('M'), '6 dual paths: 0, 1, flat and 25-point series give valid paths (nulls skipped)');
  const run = { id: 'r1', graph: [0, 2, -1, 5, 4] }, S = { deltas: { 'a:0': { d: 3, r: 1003 }, 'c:0': { d: -2, r: 1001 }, 'c:1': { d: 1, r: 1002 } } };
  const hands = [{ id: 'a', run: 'r1', rh: 1, dec: [{}] }, { id: 'c', run: 'r1', rh: 3, dec: [{}, {}] }];
  const rs = E.runSeries(run, hands, S);
  ok(JSON.stringify(rs.elo) === JSON.stringify([1000, 1003, 1003, 1002, 1002]) && rs.bank.length === 5, `6 run series: Elo per hand ${rs.elo.join(',')}`);
  ok(E.runSeries(run, [], S).elo === null, '6 an unrated run has no Elo series');
  const cs = E.careerSeries([{ id: 'c', rated: 1, t: 2, net: -1, dec: [{}, {}] }, { id: 'a', rated: 1, t: 1, net: 2, dec: [{}] }, { id: 'u', t: 3, net: 50, dec: [{}] }], S);
  ok(JSON.stringify(cs.bank) === '[0,2,1]' && JSON.stringify(cs.elo) === '[1000,1003,1002]', '6 career series: rated hands only, in time order');
}

/* ---------- 7. Retry this spot: PT.drillHand(rec, 'exact', k) ---------- */
{
  let okAll = true, n = 0;
  for (let seed = 1; seed <= 12; seed++) {
    PT.seed(seed);
    const G = PT.setupSpot({ format: 'cash', tableSize: 6, depth: 100, sit: 'any', mode: 'random', villainType: 'mix' });
    const his = [];
    for (let guard = 0; guard < 300 && !G.over; guard++) {
      const a = PT.stepAction(G);
      if (a) { PT.act(G, a.i, a.kind, a.to); continue; }
      const L = PT.legal(G, G.toAct);
      his.push(G.history.filter(x => x.kind !== 'post').length);
      PT.act(G, G.toAct, L.toCall ? 'call' : 'check');
    }
    if (!his.length || !G.over) continue;
    const rec = { id: 'x' + seed, hand: PT.handData(G), dec: his.map(hi => ({ hi })), sit: G.meta.sit, label: 'test' };
    for (let k = 0; k < his.length; k++) {
      if (!PT.canDrill(rec, 'exact')) { okAll = false; break; }
      const Gd = PT.drillHand(rec, 'exact', k);
      for (let guard = 0; guard < 300 && !Gd.over; guard++) { const a = PT.stepAction(Gd); if (!a) break; PT.act(Gd, a.i, a.kind, a.to); }
      const at = Gd.history.filter(x => x.kind !== 'post').length;
      const same = JSON.stringify(Gd.players[Gd.hero].hand) === JSON.stringify(rec.hand.holes[rec.hand.hero]);
      if (Gd.over || Gd.toAct !== Gd.hero || at !== his[k] || !same || Gd.meta.mode !== 'drill') { okAll = false; console.log('  drill mismatch', seed, k, at, his[k], Gd.toAct, Gd.hero); }
      n++;
    }
  }
  ok(okAll && n >= 10, `7 drillHand exact: ${n} retries resume at the hero's exact decision with the same cards, as an unrated drill`);
}

/* accuracy: mean balanced decision quality × 100 over saved hands since t0 */
{
  const E = PT.ELO, now = Date.now();
  const dec = (loss, pot, v) => ({ loss, pot, v, ch: 'x', best: 'y', g: { opts: [] } });
  const hands = [{ t: now, dec: [dec(0, 10, 'best'), dec(0.03, 10, 'best')] }, { t: now, dec: [dec(5, 20, 'blunder')] }, { t: now - 40 * 864e5, dec: [dec(9, 10, 'blunder')] }];
  const a = E.accuracy(hands, now - 30 * 864e5), q = Math.exp(-5 / 2);
  ok(a.n === 3 && a.hands === 2, 'accuracy counts decisions and hands since t0 only');
  ok(Math.abs(a.acc - 100 * (2 + q) / 3) < 1e-9, 'accuracy is the mean quality × 100 (losses inside the tolerance score 1)');
  ok(a.v.best === 2 && a.v.blunder === 1 && a.v.inacc === 0, 'accuracy counts each verdict');
  ok(E.accuracy([], 0).acc === null && E.accuracy(null).n === 0, 'accuracy: no decisions gives null');
  ok(Math.abs(E.accuracy(hands).acc - 100 * (2 + q + Math.exp(-9)) / 4) < 1e-9, 'accuracy without t0 uses every hand');
}
console.log(`\n${pass} passed, ${fail} failed (${((Date.now() - T0) / 1000).toFixed(1)}s)`);
if (fail) { console.log('Failures:'); for (const f of failed) console.log('  - ' + f.slice(0, 220)); }
process.exitCode = fail ? 1 : 0;
