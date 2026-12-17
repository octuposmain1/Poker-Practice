/* Wave 2.1: the Daily Cup (daily.js): dates, the day's deterministic spots (same for everyone, normal play's random
   stream untouched), seeded fixed-budget grading, the ledger (first answer counts, finished days lock), points,
   crowns, streaks, Monthly Cups, share text, links, backup sanitize/merge, and the page wiring.
   node tests/t_daily.js */
'use strict';
const path = require('path'), fs = require('fs');
const D = path.join(__dirname, '..', 'public');
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'elo', 'pools', 'ladder', 'daily'].forEach(f => require(path.join(D, 'js', f + '.js')));
const PT = globalThis.PT; PT.initStrategy();
const DY = PT.DAILY, J = x => JSON.stringify(x);
let pass = 0, fail = 0; const failed = [];
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const T0 = Date.now();
const app = fs.readFileSync(path.join(D, 'js', 'app.js'), 'utf8'), views = fs.readFileSync(path.join(D, 'js', 'views.js'), 'utf8'), html = fs.readFileSync(path.join(D, 'index.html'), 'utf8');

/* ---------- 1. Dates ---------- */
{
  ok(DY.keyValid('2026-12-17') && !DY.keyValid('2026-02-30') && !DY.keyValid('2026-13-01') && !DY.keyValid('26-12-17') && !DY.keyValid(null), '1 keyValid accepts real dates only');
  ok(DY.addDays('2026-12-31', 1) === '2027-01-01' && DY.addDays('2028-03-01', -1) === '2028-02-29' && DY.diffDays('2027-01-01', '2026-12-17') === 15, '1 addDays/diffDays across months, years and leap days');
  ok(DY.addDays('2027-03-14', 1) === '2027-03-15' && DY.addDays('2027-11-07', 1) === '2027-11-08', '1 addDays across daylight-saving changes');
  ok(DY.cupNo(DY.EPOCH) === 1 && DY.cupNo(DY.addDays(DY.EPOCH, 9)) === 10, '1 cup numbers count from the first cup');
  ok(DY.dayKey(new Date(2026, 11, 17, 23, 59)) === '2026-12-17' && DY.dayKey(new Date(2026, 11, 18, 0, 1)) === '2026-12-18', '1 dayKey is the local calendar day');
}

/* ---------- 2. The day's spots ---------- */
const K = '2026-12-17';
let day;
{
  PT.seed(4242); const before = J(PT.rngState()), r1 = PT.rnd();
  PT.seed(4242);
  day = DY.generate(K);
  const again = DY.generate(K);
  ok(J(day) === J(again), '2 the same day generates the same spots');
  ok(PT.rnd() === r1, "2 generating leaves normal play's random stream where it was");
  ok(J(DY.generate(DY.addDays(K, 1))) !== J(day), '2 another day has other spots');
  ok(day.v === 1 && day.key === K && day.no === 1 && day.spots.length === DY.N && day.spots.every((s, i) => s && s.i === i), '2 fifteen spots in order');
  const st = day.spots.map(s => PT.SIT.find(x => x.id === s.sit).street);
  ok(J(st) === J([0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 3, 3]), '2 street mix: 6 preflop, 4 flop, 3 turn, 2 river');
  ok(day.spots.filter(s => s.fmt === 'mtt').length === 4 && day.spots[4].fmt === 'mtt' && day.spots[5].fmt === 'mtt', '2 four tournament spots, the two short-stack slots among them');
  ok(day.spots.every(s => s.fmt === 'mtt' || s.sit !== 'pushfold'), '2 push/fold only in tournaments');
  let all = true, n = 0;
  for (let d = 0; d < 20; d++) {
    const dd = DY.generate(DY.addDays(K, d));
    for (const s of dd.spots) { n++; let G = null; try { G = DY.game(s); } catch (e) { /* counted below */ } if (!(G && !G.over && G.toAct === G.hero && G.street === PT.SIT.find(x => x.id === s.sit).street)) { all = false; console.log('  bad spot', dd.key, s.i, s.sit); } }
  }
  ok(all, `2 every spot of 20 days rebuilds at the hero's decision on its street (${n} spots)`);
  const sits = DY.slots(K).map(s => s.sit), flop = sits.slice(6, 10);
  ok(new Set(flop).size === flop.length, '2 a day draws its flop situations without repeats');
}

/* ---------- 3. Grading: fixed seed and iteration budget ---------- */
{
  ok(DY.BUDGET.maxMs >= 1e8 && DY.BUDGET.lockMs >= 1e8 && DY.BUDGET.maxIter > 0, '3 the budget is iteration-bound, never clock-bound');
  ok(DY.seedOf(K, 3) === DY.seedOf(K, 3) && DY.seedOf(K, 3) !== DY.seedOf(K, 4), '3 each spot has its own fixed seed');
  const ev = s => { const G = DY.game(s); PT.seed(DY.seedOf(K, s.i)); const E = PT.evaluate(G, G.hero, { budget: DY.BUDGET, mode: 'dcfr' }); return E.opts.map((o, i) => o.label + ':' + E.res.base[i].ev.toFixed(6)).join('|'); };
  const picks = [0, 6, 10, 13];
  ok(picks.every(i => ev(day.spots[i]) === ev(day.spots[i])), '3 a spot grades identically every time (preflop, flop, turn, river)');
}

/* ---------- 4. Ledger, points and crowns ---------- */
const dec = (v, loss = 0) => ({ v, loss, ch: 'Fold', best: 'Call 2bb' });
{
  const L = DY.empty(), now = 1e12;
  ok(DY.answer(L, K, 0, dec('best'), K, now).p[0][0] === 0, '4 an answer is recorded');
  DY.answer(L, K, 0, dec('blunder', 9), K, now + 1);
  ok(L.days[K].p[0][0] === 0, '4 the first answer to a spot counts');
  ok(DY.answer(L, K, 15, dec('best'), K, now) === null && DY.answer(L, 'nope', 0, dec('best'), K, now) === null && DY.answer(L, K, 1, { v: 'x' }, K, now) === null, '4 bad spot, day or verdict refused');
  ok(DY.nextSpot(L.days[K]) === 1 && DY.nextSpot(undefined) === 0, '4 nextSpot is the first unanswered');
  for (let i = 1; i < 15; i++) DY.answer(L, K, i, dec(i < 10 ? 'best' : 'inacc', 0.1), K, now + i);
  const r = DY.result(L.days[K]);
  ok(r.done && r.pts === 10 * 3 + 5 * 2 && r.max === 45 && r.crown && r.on, '4 points 3/2/1/0; no mistake or blunder makes a crown');
  const L2 = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(L2, K, i, dec(i ? 'best' : 'mistake', 1), K, now);
  ok(!DY.result(L2.days[K]).crown && DY.result(L2.days[K]).pts === 43, '4 one mistake loses the crown');
  const L3 = DY.empty(); DY.answer(L3, K, 0, dec('best'), DY.addDays(K, 2), now);
  ok(L3.days[K].on === 0, '4 a day started after its date is practice');
}

/* ---------- 5. Streaks, months, trophies ---------- */
{
  const L = DY.empty(), full = (k, v = 'best', today = k) => { for (let i = 0; i < 15; i++) DY.answer(L, k, i, dec(v), today, 1e12); };
  full('2026-12-17'); full('2026-12-18'); full('2026-12-19'); full('2026-12-21'); full('2026-12-22', 'mistake'); full('2026-12-23', 'best', '2026-12-25');
  const s = DY.streaks(L, '2026-12-22');
  ok(s.cur === 2 && s.best === 3, '5 streaks: current and best; practice days never count');
  ok(DY.streaks(L, '2026-12-23').cur === 2 && DY.streaks(L, '2026-12-24').cur === 0, '5 a streak lives until a full day is missed');
  const m = DY.month(L, '2026-12');
  ok(m.days === 5 && m.pts === 4 * 45 + 15 && m.crowns === 4 && m.cup === null && m.next[0] === 'bronze', '5 a month sums its counted days');
  ok(DY.cupOf(250) === 'bronze' && DY.cupOf(500) === 'silver' && DY.cupOf(800) === 'gold' && DY.cupOf(249) === null, '5 Monthly Cup thresholds');
  const T = DY.trophies(L, '2026-12-22');
  ok(T.crowns === 4 && T.days === 5 && T.best.pts === 45 && T.now.ym === '2026-12' && T.months.length === 1, '5 the Trophy Case');
}

/* ---------- 6. Sharing and links ---------- */
{
  const L = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(L, K, i, dec(['best', 'inacc', 'mistake', 'blunder'][i % 4]), K, 1e12);
  const t = DY.shareText(L.days[K], K, 'https://x.test/#daily=' + K), lines = t.split('\n');
  ok(lines[0] === 'Poker Daily #1 · 24/45' && lines[1] === '🟩🟨🟧🟥🟩' && lines.length === 5 && lines[4].endsWith('#daily=' + K), '6 share text: score, 3x5 grid, link');
  ok(!/Fold|Call/.test(t), '6 share text never gives away an answer');
  ok(J(DY.parseLink('#daily=2026-12-20')) === J({ key: '2026-12-20', s: null }) && DY.parseLink('#daily=2026-12-20&s=4').s === 3 && DY.parseLink('#daily=2026-12-20&s=99').s === null && DY.parseLink('#daily=2026-02-30') === null && DY.parseLink('#x') === null, '6 parseLink');
}

/* ---------- 7. Backup ---------- */
{
  const L = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(L, K, i, dec('best'), K, 1e12);
  DY.answer(L, '2026-12-18', 0, dec('mistake', 2), '2026-12-18', 1e12);
  const back = DY.sanitize(JSON.parse(J(L)));
  ok(J(back) === J(L), '7 sanitize keeps a real ledger as it is');
  ok(J(DY.sanitize({ v: 2 })) === J(DY.empty()) && J(DY.sanitize(null)) === J(DY.empty()), '7 a wrong version or junk gives an empty ledger');
  const bad = JSON.parse(J(L)); bad.days['2026-12-18'].p[1] = [7, 1, 'x', 'y']; bad.days['2026-99-01'] = bad.days[K]; bad.days[K].p.length = 14;
  const sb = DY.sanitize(bad);
  ok(!sb.days[K] && !sb.days['2026-99-01'] && sb.days['2026-12-18'].p[1] === null, '7 sanitize drops bad days and bad answers');
  const A = DY.empty(); DY.answer(A, '2026-12-18', 1, dec('best'), '2026-12-18', 1e12);
  DY.merge(A, L);
  ok(A.days[K].done && A.days['2026-12-18'].p[0][0] === 2 && A.days['2026-12-18'].p[1][0] === 0, '7 merge: new days come in, unfinished days combine');
  const B = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(B, K, i, dec('blunder', 5), K, 2e12);
  DY.merge(B, L);
  ok(B.days[K].p[0][0] === 0, '7 merge: of two finished days the earlier finish stays');
}

/* ---------- 8. Page wiring ---------- */
{
  ok(/<button class="tab"[^>]*data-mode="daily" data-grp="play"/.test(html) && /<section class="view daily" id="daily" hidden><\/section>/.test(html), '8 index.html: Daily Cup tab and view');
  ok(/js\/ladder\.js"><\/script>\s*<script src="js\/daily\.js">/.test(html), '8 daily.js loads after ladder.js');
  ok(/daily: 'Daily Cup' };/.test(app) && /GRP = \{[^}]*daily: 'play'/.test(app), '8 app.js: KIND and the Play group know the Daily Cup');
  ok(/seed: PT\.DAILY\.seedOf\(play\.key, play\.i\), budget: PT\.DAILY\.BUDGET/.test(app) && /H\.deep = dly \? null/.test(app), '8 a daily spot is graded with its seed and budget, no deep grade');
  ok(/const sizer = [^;]*play\.kind !== 'daily'/.test(app), '8 no custom bet size in the Daily Cup');
  ok(/if \(H\.dailyDone\) \{ render\(\); return; \}/.test(app) && /\|\| H\.dailyDone\) return;/.test(app), '8 the hand stops after the one decision');
  ok(/pdt-daily/.test(app) && /daily: DLY\.L \}\)/.test(views) && /PT\.DAILY\.merge\(DLY\.L, dlyIn\)/.test(views), '8 ledger stored and in backups');
  ok(!/PT\.evaluate\(/.test(app + views), '8 page scripts never call PT.evaluate directly');
}

console.log(`\n${pass} passed, ${fail} failed (${((Date.now() - T0) / 1000).toFixed(1)}s)`);
if (fail) { console.log('Failed:\n  ' + failed.join('\n  ')); process.exit(1); }
