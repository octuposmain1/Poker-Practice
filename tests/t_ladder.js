/* Wave 1.3: Mastery Ladder, Boss Runs and the Blunder Queue (ladder.js): tier data, the lesson gate, unlocks and
   skip-ahead, the accuracy boss gate, the queue's schedule, backup sanitize/merge and BK.run's cfg.boss.
   node tests/t_ladder.js */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const D = path.join(__dirname, '..', 'public');
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'elo', 'pools', 'ladder'].forEach(f => require(path.join(D, 'js', f + '.js')));
const PT = globalThis.PT; PT.initStrategy();
const LD = PT.LADDER, DAY = 864e5;
let pass = 0, fail = 0; const failed = [];
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const T0 = Date.now(), J = x => JSON.parse(JSON.stringify(x));
const app = fs.readFileSync(path.join(D, 'js', 'app.js'), 'utf8'), views = fs.readFileSync(path.join(D, 'js', 'views.js'), 'utf8');
const grab = (src, re) => (src.match(re) || [''])[0];
/* a saved hand record with these decisions ([v, loss]) */
let hid = 0;
const hand = (decs, o = {}) => Object.assign({ id: 'h' + (++hid).toString(36), t: 1e12 + hid * 1000, mode: 'pick', dec: decs.map(([v, loss]) => ({ v, loss, ctx: 'Preflop: open first in', err: v === 'best' ? null : 'Too passive', st: 0, ch: 'Fold' })) }, o);

/* ---------- 1. Tier data ---------- */
{
  const sits = new Set(PT.SIT.map(s => s.id));
  ok(LD.TIERS.length === 5 && LD.TIERS.every(T => T.les.length === 3), '1 five tiers of three lessons');
  ok(LD.TIERS.every(T => T.les.every(l => l.sits.length && l.sits.every(s => sits.has(s)))), '1 every lesson situation is in PT.SIT');
  ok(LD.TIERS.every(T => PT.POOLS.get(T.boss.pool) && T.boss.acc >= 50 && T.boss.acc <= 100), '1 every boss names a real pool and has an accuracy bar');
  ok(LD.TIERS.slice(0, 4).every((T, i) => i === 0 || T.boss.acc >= LD.TIERS[i - 1].boss.acc), '1 cash boss bars never loosen up the ladder');
  for (const T of LD.TIERS) for (let l = 1; l <= 3; l++) {
    PT.seed(T.t * 10 + l);
    const o = LD.lessonSpot(LD.lid(T.t, l), PT.rnd);
    let G = null; try { G = PT.setupSpot(o); } catch (e) { /* reported below */ }
    ok(G && G.players && T.les[l - 1].sits.includes(o.sit) && G.meta.sit === o.sit, `1 lesson ${T.t}.${l} deals its own spot (${o.sit}, ${o.format}${o.stage !== 'chip' ? ' ' + o.stage : ''})`);
  }
  const c = LD.bossCfg(4);
  ok(c && c.exam === true && c.rated === true && c.boss === 4 && c.pool === 'nl25' && c.hands === 30 && LD.bossCfg(5).kind === 'sng' && LD.bossCfg(9) === null, '1 bossCfg: pool run, exam + rated, tier tag; tier 4 plays 30 hands');
  const r = PT.createRun(LD.bossCfg(1));
  ok(r.cfg.boss === 1 && r.cfg.exam && r.cfg.pool === 'home', '1 createRun keeps cfg.boss');
}

/* ---------- 2. Lesson gate: 75% good (best or inaccuracy) and at most 1 blunder over the latest 12 ---------- */
{
  const L = LD.empty(), id = '1.1';
  let passed = false;
  for (let i = 0; i < 11; i++) passed = LD.lessonPut(L, id, hand([['best', 0.02]]), 1000 + i) || passed;
  ok(!passed && LD.lessonStat(L, id).n === 11 && !LD.lessonStat(L, id).pass, '2 eleven good decisions: not yet (needs 12)');
  const h12 = hand([['mistake', 1.2]]);
  passed = LD.lessonPut(L, id, h12, 2000);
  const st = LD.lessonStat(L, id);
  ok(passed && st.pass && st.done && Math.abs(st.good - 11 / 12) < 1e-9, '2 the twelfth passes it (11 of 12 good)');
  ok(!LD.lessonPut(L, id, h12, 2001) && LD.lessonStat(L, id).n === 12, '2 the same decision again counts once');
  const mix = (good, bad, bv) => { const X = LD.empty(); for (let i = 0; i < 12; i++) LD.lessonPut(X, id, hand([i < good ? [i % 2 ? 'inacc' : 'best', 0.2] : [i < good + bad ? bv : 'mistake', 3]]), 1); return LD.lessonStat(X, id); };
  ok(mix(9, 0).pass && !mix(8, 0).pass, '2 9 of 12 good passes, 8 of 12 does not (inaccuracies count as good)');
  ok(mix(10, 1, 'blunder').pass && !mix(10, 2, 'blunder').pass && mix(10, 2, 'mistake').pass, '2 at most one blunder in the window');
  const L4 = LD.empty(), hs = [];
  for (let i = 0; i < 12; i++) { const h = hand([[i < 4 ? 'mistake' : 'best', i < 4 ? 2 : 0]]); hs.push(h); LD.lessonPut(L4, id, h, 1); }
  ok(!LD.lessonStat(L4, id).pass, '2 four mistakes in 12: not passed');
  hs[0].dec[0] = { v: 'inacc', loss: 0.3 }; LD.lessonPut(L4, id, hs[0], 2);
  ok(LD.lessonStat(L4, id).pass && LD.lessonStat(L4, id).n === 12, '2 a regrade rewrites its own entry (and can pass the lesson)');
  const L5 = LD.empty();
  for (let i = 0; i < 40; i++) LD.lessonPut(L5, id, hand([['blunder', 5]]), 1);
  for (let i = 0; i < 12; i++) LD.lessonPut(L5, id, hand([['best', 0]]), 1);
  ok(LD.lessonStat(L5, id).pass && Object.keys(L5.les[id].e).length === 30, '2 only the latest 12 count; at most 30 are kept');
  ok(!LD.lessonPut(L, '9.9', hand([['best', 0]]), 1) && !L.les['9.9'], '2 unknown lessons are ignored');
}

/* ---------- 3. Unlocks and skip-ahead ---------- */
{
  const L = LD.empty();
  let lad = LD.ladder(L);
  ok(lad[0].unlocked && !lad[1].unlocked && !lad[0].lessonsDone, '3 start: tier 1 open, tier 2 locked');
  for (let l = 1; l <= 3; l++) for (let i = 0; i < 12; i++) LD.lessonPut(L, '1.' + l, hand([['best', 0]]), 1);
  lad = LD.ladder(L);
  ok(lad[0].lessonsDone && !lad[0].bossPassed && !lad[1].unlocked, '3 three lessons done: boss ready, tier 2 still locked');
  const run = Object.assign(PT.createRun(LD.bossCfg(1)), { status: 'done' });
  LD.bossPut(L, run, Array.from({ length: 30 }, () => ({ v: 'best', loss: 0.1 })), 5);
  lad = LD.ladder(L);
  ok(lad[0].bossPassed && lad[0].done && lad[1].unlocked && !lad[2].unlocked, '3 boss 1 passed: tier 2 opens');
  const S = LD.empty(), r3 = Object.assign(PT.createRun(LD.bossCfg(3)), { status: 'done' });
  LD.bossPut(S, r3, Array.from({ length: 30 }, () => ({ v: 'best', loss: 0, st: 1 })), 5);
  lad = LD.ladder(S);
  ok(lad[0].done && lad[1].done && lad[2].done && lad[3].unlocked && !lad[4].unlocked && lad[0].lessons.every(x => x.done), '3 skip-ahead: passing boss 3 marks tiers 1-3 done and opens tier 4');
}

/* ---------- 4. Boss gate: decisions only ---------- */
{
  const mk = (t, st, o) => Object.assign(PT.createRun(LD.bossCfg(t)), { status: st }, o || {});
  const ds = (n, loss, bl = 0) => Array.from({ length: n }, (x, i) => ({ v: i < bl ? 'blunder' : 'best', loss: i < bl ? 0 : loss, st: 1 })); // after the flop, so tiers 3-4's minimum is met
  // pot 0: quality = exp(-loss), so accuracy = 100·exp(-loss)
  let r = LD.bossEval(mk(1, 'done', { heroNet: -60 }), ds(30, 0.1));
  ok(r.pass && Math.abs(r.acc - 100 * Math.exp(-0.1)) < 0.05, `4 pass at accuracy ${r.acc.toFixed(1)} while losing 60bb (luck does not fail a boss)`);
  r = LD.bossEval(mk(1, 'done', { heroNet: 90 }), ds(30, 0.8));
  ok(!r.pass && /accuracy/.test(r.why) && /bar is 85/.test(r.why), '4 fail at accuracy 44.9 while winning 90bb (luck does not pass one)');
  ok(!LD.bossEval(mk(1, 'ended'), ds(30, 0)).pass, '4 ended early: fail');
  ok(!LD.bossEval(mk(1, 'done'), ds(14, 0)).pass && LD.bossEval(mk(1, 'done'), ds(15, 0)).pass && LD.bossEval(mk(4, 'done'), ds(23, 0)).pass && !LD.bossEval(mk(4, 'done'), ds(22, 0)).pass, '4 cash needs 3 graded decisions per 4 hands (15 of 20, 23 of 30)');
  ok(LD.bossEval(mk(5, 'done', { place: 9 }), ds(15, 0.1)).pass && !LD.bossEval(mk(5, 'done', { place: 1 }), ds(14, 0)).pass, '4 MTT Bubble: 15 decisions; finishing place does not count');
  ok(LD.bossEval(mk(1, 'done'), ds(30, 0, 3)).pass && !LD.bossEval(mk(1, 'done'), ds(30, 0, 4)).pass, '4 at most 3 blunders');
  { const w = LD.bossEval(mk(1, 'done'), ds(30, 0.8, 4)).why; ok(/accuracy/.test(w) && /4 blunders/.test(w), '4 both reasons named when both fail'); }
  ok(LD.bossEval(mk(1, 'done'), ds(30, 0.162)).pass && !LD.bossEval(mk(1, 'done'), ds(30, 0.166)).pass, '4 the bar is 85 at tier 1 (85.0 passes, 84.7 fails)');
  {
    const Lx = LD.empty(), e1 = mk(1, 'ended'), d1 = mk(1, 'done');
    LD.bossPut(Lx, e1, ds(2, 0), 1); LD.bossPut(Lx, d1, ds(30, 0.3), 2);
    ok(Lx.boss[1].runs[e1.id].length === 7 && Lx.boss[1].runs[e1.id][6] === null && Lx.boss[1].runs[d1.id][6] === LD.bossEval(d1, ds(30, 0.3)).acc && Math.abs(LD.ladder(Lx)[0].bestAcc - 74.1) < 1e-9, '4 an ended run keeps no score, so best try shows the finished one (74.1)');
    const back = LD.merge(LD.empty(), JSON.parse(JSON.stringify(Lx)));
    ok(back.boss[1].runs[d1.id][6] === 74.1 && back.boss[1].runs[e1.id].length === 7 && back.boss[1].runs[e1.id][6] === null, '4 backups keep scored and unscored runs');
    // an earlier-rule record (6 fields) survives backups and keeps its verdict through a late regrade
    const o1 = mk(1, 'done'); Lx.boss[1].runs[o1.id] = [1, 0.12, 30, 0, 3, 3];
    const kept = LD.merge(LD.empty(), JSON.parse(JSON.stringify(Lx)));
    const rg = LD.bossPut(kept, o1, ds(30, 0.9), 9);
    ok(kept.boss[1].runs[o1.id].length === 6 && kept.boss[1].runs[o1.id][0] === 1 && rg.pass, '4 an earlier-rule run keeps its 6-field verdict after backup and regrade');
    const bad = LD.empty(); bad.boss[1] = { passed: 0, runs: {} }; bad.boss[1].runs.x = [0, 0.3, 30, 0, 3, 3, 105]; bad.boss[1].runs.y = [0, 0.3, 30, 0, 3, 3, 'x'];
    const bk = LD.merge(LD.empty(), JSON.parse(JSON.stringify(bad)));
    ok(bk.boss[1].runs.x.length === 7 && bk.boss[1].runs.x[6] === null && bk.boss[1].runs.y[6] === null, '4 a bad accuracy field becomes null, never an earlier-rule record');
    // 84.96 shows as 85.0 and passes: judged as shown
    const near = LD.bossEval(mk(1, 'done'), ds(30, 0.163));
    ok(near.acc === 85 && near.pass, '4 judged at one decimal (84.96 shows and counts as 85.0)');
    // a real pot: quality = exp(-loss / (0.1·pot)) for pots over 10bb
    const pot = n => Array.from({ length: n }, () => ({ v: 'inacc', loss: 3, potBB: 100 }));
    ok(Math.abs(LD.bossEval(mk(1, 'done'), pot(30)).acc - Math.round(1000 * Math.exp(-0.3)) / 10) < 1e-9, '4 pot-scaled: losing 3bb of a 100bb pot scores 74.1');
  }
  {
    // postflop minimum (tiers 3 and 4): the decisions' street (st) counts; st >= 1 is after the flop
    const pf = (n, post) => Array.from({ length: n }, (x, i) => ({ v: 'best', loss: 0, st: i < post ? 2 : 0 }));
    const r3 = LD.bossEval(mk(3, 'done'), pf(30, 5)), r3b = LD.bossEval(mk(3, 'done'), pf(30, 6));
    ok(!r3.pass && /after the flop/.test(r3.why) && r3b.pass && !r3.full, '4 tier 3 needs 6 decisions after the flop (5 fails and keeps no score)');
    ok(!LD.bossEval(mk(4, 'done'), pf(30, 9)).pass && LD.bossEval(mk(4, 'done'), pf(30, 10)).pass && LD.bossEval(mk(1, 'done'), pf(30, 0)).pass, '4 tier 4 needs 10; preflop tiers need none');
    // the session plays on until the minimum is met, for at most twice its hands
    const run = PT.createRun(LD.bossCfg(3)), G0 = PT.runSetupHand(run);
    ok(run.cfg.postMin === 6 && run.cfg.hands === 20, '4 boss 3 session: 20 hands, 6 decisions after the flop');
    const step = post => { const G = PT.runSetupHand(run); G.results = { net: G.players.map(() => 0) }; PT.runAfterHand(run, G, { n: 1, loss: 0, good: 1, post }); };
    for (let i = 0; i < 20; i++) step(0);
    ok(run.status === 'live' && run.hands === 20, '4 after 20 hands with no postflop decisions the session plays on');
    for (let i = 0; i < 5; i++) step(1);
    ok(run.status === 'live', '4 still on at 5 of 6');
    step(1);
    ok(run.status === 'done' && run.hands === 26, '4 done once the sixth decision after the flop is made');
    const run2 = PT.createRun(LD.bossCfg(4)); for (let i = 0; i < 60; i++) { const G = PT.runSetupHand(run2); G.results = { net: G.players.map(() => 0) }; PT.runAfterHand(run2, G, { n: 1, loss: 0, good: 1, post: 0 }); if (run2.status !== 'live') break; }
    ok(run2.status === 'done' && run2.hands === 60, '4 capped at twice the hands (60 for boss 4)');
  }
  ok(!LD.bossEval(mk(3, 'done'), ds(30, 0.14)).pass && LD.bossEval(mk(3, 'done'), ds(30, 0.127)).pass, '4 tier 3 asks for 88');
  const L = LD.empty(), run = mk(2, 'done');
  LD.bossPut(L, run, ds(30, 0.9), 1);
  ok(!L.boss[2].passed && L.boss[2].runs[run.id][0] === 0, '4 a failed try is recorded');
  LD.bossPut(L, run, ds(30, 0.1), 2);
  ok(L.boss[2].passed === 2 && Object.keys(L.boss[2].runs).length === 1, '4 a regrade re-records the same run (no second try)');
  ok(LD.bossPut(L, mk(2, 'live'), ds(30, 0), 3) && Object.keys(L.boss[2].runs).length === 1, '4 a live run is never recorded');
}

/* ---------- 5. Blunder Queue ---------- */
{
  const L = LD.empty(), t = 1e12;
  const h = hand([['best', 0], ['mistake', 1.5], ['blunder', 4]]);
  LD.qSync(L, h, t);
  ok(Object.keys(L.q).length === 2 && L.q[h.id + ':1'].box === 1 && L.q[h.id + ':2'].due === t, '5 mistakes and blunders join at box 1, due at once');
  ok(LD.qSync(L, hand([['blunder', 9]], { mode: 'drill' }), t) === 0 && Object.keys(L.q).length === 2, '5 drills never feed the queue');
  ok(LD.qDue(L, t)[0] === h.id + ':2', '5 biggest loss first');
  const k = h.id + ':2';
  ok(LD.drillType(L.q[k]) === 'exact', '5 box 1-2 replays the same cards');
  let now = t, steps = [];
  for (let b = 1; b <= 5; b++) { const r = LD.qReview(L, k, true, now); steps.push(r.retired ? 'R' : Math.round((r.due - now) / DAY)); if (!r.retired) { if (b === 2) ok(LD.drillType(L.q[k]) === 'newcards', '5 from box 3 the same line with new cards'); now = r.due; } }
  ok(steps.join() === '1,3,7,21,R' && !L.q[k] && L.qx[k] && L.qr === 1, `5 passes step 1, 3, 7, 21 days, then retire (${steps.join()})`);
  LD.qSync(L, h, now);
  ok(!L.q[k], '5 a retired decision never comes back');
  const k1 = h.id + ':1';
  LD.qReview(L, k1, true, t); const f = LD.qReview(L, k1, false, t + 5);
  ok(f.box === 1 && L.q[k1].due === t + 5 + DAY && L.q[k1].n === 2 && L.q[k1].ok === 1, '5 a failed review goes back to box 1, due tomorrow');
  ok(LD.passOf('inacc') && LD.passOf('best') && !LD.passOf('mistake'), '5 best or inaccuracy passes a review');
  h.dec[1].v = 'best'; LD.qSync(L, h, t);
  ok(!L.q[k1], '5 a regrade that clears the mistake drops it');
  const h2 = hand([['best', 0]]); LD.qSync(L, h2, t); h2.dec[0] = { v: 'blunder', loss: 3, ctx: 'x' }; LD.qSync(L, h2, t);
  ok(!!L.q[h2.id + ':0'], '5 a regrade that finds a blunder adds it');
  const C = LD.empty();
  for (let i = 0; i < 230; i++) LD.qSync(C, hand([['mistake', 1 + i / 100]]), t);
  const losses = Object.values(C.q).map(x => x.loss);
  ok(losses.length === 200 && Math.min(...losses) >= 1.3 - 1e-9, '5 capped at 200, smallest losses dropped');
  const P = LD.empty(), a = hand([['mistake', 1]]), b = hand([['mistake', 1]]);
  LD.qSync(P, a, t); LD.qSync(P, b, t);
  ok(LD.qPrune(P, key => key.startsWith(a.id + ':')) === 1 && Object.keys(P.q).length === 1, '5 items whose hand is gone are pruned');
  ok(LD.qDue(P, t, () => false).length === 0, '5 qDue honours the has() filter (live exam runs, missing hands)');
}

/* ---------- 6. Backup ---------- */
{
  const L = LD.empty();
  for (let i = 0; i < 12; i++) LD.lessonPut(L, '2.1', hand([['best', 0]]), 100 + i);
  LD.bossPut(L, Object.assign(PT.createRun(LD.bossCfg(1)), { status: 'done' }), Array.from({ length: 30 }, () => ({ v: 'best', loss: 0 })), 50);
  LD.qSync(L, hand([['blunder', 3]]), 70);
  const back = LD.sanitize(J(L));
  ok(JSON.stringify(back) === JSON.stringify(J(L)), '6 sanitize keeps a valid ledger exactly');
  const junk = { v: 1, les: { '2.1': { done: 'x', e: { 'bad key': [1, 1, 1, 1], 'h1:0': [1, 4, 3, 4], 'h2:0': [0.1, 1, 5, 6] } }, '7.1': { done: 1, e: {} }, __proto__: { x: 1 } },
    boss: { 1: { passed: 5, runs: { r1: [1, 0.1, 30, 0, 5, 5], r2: ['x'] } }, 9: { passed: 1, runs: {} } }, q: { 'h3:0': { box: 9, due: 1, loss: 1 }, 'h4:1': { box: 2, due: 1, loss: 2, ctx: '<b>', run: 7 } }, qx: { 'h5:0': 'x' }, qr: -1 };
  const s = LD.sanitize(junk);
  ok(Object.keys(s.les).join() === '2.1' && s.les['2.1'].done === 0 && Object.keys(s.les['2.1'].e).join() === 'h2:0', '6 sanitize drops bad lessons, keys and entries');
  ok(Object.keys(s.boss).join() === '1' && Object.keys(s.boss[1].runs).join() === 'r1' && Object.keys(s.q).join() === 'h4:1' && s.q['h4:1'].run === null && !Object.keys(s.qx).length && s.qr === 0, '6 sanitize drops bad bosses, queue items and counters');
  ok(LD.sanitize(null).v === 1 && LD.sanitize({ v: 2 }).q && !Object.keys(LD.sanitize([1, 2]).les).length, '6 sanitize: junk gives an empty ledger');
  // merge: passed stays passed, newer entries win, retired stays retired
  const A = LD.empty(), B = LD.empty(), hh = hand([['mistake', 2]]), k = hh.id + ':0';
  LD.qSync(A, hh, 10); LD.qSync(B, hh, 10); LD.qReview(B, k, true, 20);
  B.boss[3] = { passed: 9, runs: {} }; A.boss[3] = { passed: 0, runs: {} };
  LD.merge(A, J(B));
  ok(A.q[k].box === 2 && A.boss[3].passed === 9, '6 merge: the newer queue item and a pass come over');
  B.boss[3].passed = 0; LD.merge(A, J(B));
  ok(A.boss[3].passed === 9, '6 merge never un-passes a boss');
  const R = LD.empty(); R.qx[k] = 30; R.qr = 1;
  LD.merge(A, J(R));
  ok(!A.q[k] && A.qx[k] === 30 && A.qr === 1, '6 merge: a retired item stays retired');
  LD.merge(A, J(B));
  ok(!A.q[k], '6 merge: an old backup cannot bring a retired item back');
  // BK.run
  const end = 'return { hand, run };\n})();', i0 = views.indexOf('const BK = (() => {'), i1 = views.indexOf(end);
  const BK = vm.runInNewContext([grab(app, /const VRANK = .*;/), grab(app, /const KIND = .*;/), grab(app, /const DRILL = .*;/), grab(views, /const OPP = .*;/), views.slice(i0, i1 + end.length), 'BK'].join('\n'), { PT, Date, Math, JSON, Number, Set, Object, Array, String, RegExp, isFinite, parseInt });
  const r = PT.createRun(LD.bossCfg(3));
  ok(BK.run(J(r)).cfg.boss === 3 && BK.run(J(r)).cfg.exam === true && BK.run(J(r)).cfg.pool === 'nl25', '6 BK.run keeps cfg.boss 1-5');
  const bad = J(r); bad.cfg.boss = 7; const bad2 = J(r); bad2.cfg.boss = '3';
  ok(!('boss' in BK.run(bad).cfg) && !('boss' in BK.run(bad2).cfg) && BK.run(bad).cfg.pool === 'nl25', '6 BK.run drops other boss values; the run imports as a pool run');
  ok(/ladder: LAD\.L/.test(views) && /PT\.LADDER\.merge\(LAD\.L/.test(views), '6 backups carry the ladder and imports merge it');
}

/* ---------- 7. Wiring ---------- */
{
  ok(/ladHand\(rec, ds\)/.test(app) && /ladRegrade\(rec\)/.test(app) && /if \(run\.cfg\.boss\) ladBoss\(run\)/.test(views), '7 saved hands, deep regrades and finished boss runs reach the ledger');
  const html = fs.readFileSync(path.join(D, 'index.html'), 'utf8');
  ok(/data-mode="train"/.test(html) && /<section class="view train" id="train"/.test(html), '7 Train tab and view');
  const rail = html.slice(html.indexOf('<nav class="rail"'), html.indexOf('</nav>', html.indexOf('<nav class="rail"')));
  ok(rail.includes('id="bSettings"') && !html.slice(html.indexOf('<div class="bar" id="bar">'), html.indexOf('<main')).includes('bSettings'), '7 Settings lives in the left rail, reachable from every tab');
}

console.log(`\n${pass} passed, ${fail} failed (${((Date.now() - T0) / 1000).toFixed(1)}s)`);
if (fail) { console.log('Failed:\n  ' + failed.join('\n  ')); process.exit(1); }
