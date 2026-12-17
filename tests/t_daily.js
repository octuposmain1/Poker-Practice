/* Wave 2.1: the Daily Cup (daily.js): dates, the day's deterministic spots (same for everyone, normal play's random
   stream untouched), seeded fixed-budget grading, the ledger (first answer counts, finished days lock), points,
   crowns, streaks, Monthly Cups, share text, links, backup sanitize/merge, and the page wiring.
   node tests/t_daily.js */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const D = path.join(__dirname, '..', 'public');
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'elo', 'pools', 'ladder', 'daily', 'solver'].forEach(f => require(path.join(D, 'js', f + '.js')));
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
  ok(day.v === 1 && day.key === K && day.no === DY.cupNo(K) && day.spots.length === DY.N && day.spots.every((s, i) => s && s.i === i), '2 fifteen spots in order');
  const st = day.spots.map(s => PT.SIT.find(x => x.id === s.sit).street);
  ok(J(st) === J([0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 3, 3]), '2 street mix: 6 preflop, 4 flop, 3 turn, 2 river');
  ok(day.spots.filter(s => s.fmt === 'mtt').length === 4 && day.spots[4].fmt === 'mtt' && day.spots[5].fmt === 'mtt', '2 four tournament spots, the two short-stack slots among them');
  ok(day.spots.every(s => s.fmt === 'mtt' || s.sit !== 'pushfold'), '2 push/fold only in tournaments');
  let all = true, n = 0;
  for (let d = 0; d < 20; d++) {
    const dd = DY.generate(DY.addDays(K, d));
    for (const s of dd.spots) { n++; let G = null; try { G = DY.game(s); } catch (e) { /* counted below */ } if (!(G && !G.over && G.toAct === G.hero && G.street === PT.SIT.find(x => x.id === s.sit).street)) { all = false; console.log('  bad spot', dd.key, s.i, s.sit); } }
  }
  let whole = true;
  for (let d = 0; d < 200; d += 7) { const dd = DY.generate(DY.addDays(K, d)); if (!dd.spots.every(Boolean)) whole = false; }
  ok(whole, '2 no day (sampled over 200 days, past the packs) has a missing spot');
  const src = fs.readFileSync(path.join(D, 'js', 'daily.js'), 'utf8');
  ok(/makeSpot\(k, s\) \|\| makeSpot\([^;]*'f', 40\) \|\|[^;]*'z', 400\)/.test(src), '2 the fallback deals new hands, ending in a cash open that always deals');
  ok(all, `2 every spot of 20 days rebuilds at the hero's decision on its street (${n} spots)`);
  let uniq = true;
  for (let d = 0; d < 60; d++) { const sits = DY.slots(DY.addDays(K, d)).map(s => s.sit), pre = sits.slice(0, 4), flop = sits.slice(6, 10); if (new Set(pre).size !== 4 || new Set(flop).size !== 4) uniq = false; }
  ok(uniq, '2 over 60 days, no day repeats a preflop or flop situation');
}

/* ---------- 3. Grading: fixed seed and iteration budget ---------- */
{
  ok(DY.BUDGET.maxMs >= 1e8 && DY.BUDGET.lockMs >= 1e8 && DY.BUDGET.maxIter > 0, '3 the budget is iteration-bound, never clock-bound');
  ok(DY.seedOf(K, 3) === DY.seedOf(K, 3) && DY.seedOf(K, 3) !== DY.seedOf(K, 4), '3 each spot has its own fixed seed');
  const ev = s => { const G = DY.game(s); PT.seed(DY.seedOf(K, s.i)); const E = PT.evaluate(G, G.hero, { budget: DY.BUDGET, mode: 'dcfr' }); return E.opts.map((o, i) => o.label + ':' + E.res.base[i].ev.toFixed(6)).join('|'); };
  const picks = [0, 6, 10, 13];
  ok(picks.every(i => ev(day.spots[i]) === ev(day.spots[i])), '3 a spot grades identically every time (preflop, flop, turn, river)');
  PT.seed(99); PT.rnd(); PT.rnd();
  ok(ev(day.spots[6]) === (PT.seed(5), ev(day.spots[6])), '3 the grade does not depend on the random state before it');
}

/* ---------- 3b. Grade packs (tools/build_daily.js) ---------- */
{
  const file = path.join(D, 'daily', K + '.json');
  ok(fs.existsSync(file), '3b a pack ships for ' + K);
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(DY.packOk(p, K) && !DY.packOk(p, DY.addDays(K, 1)) && p.iters === DY.BUDGET.maxIter, '3b the pack is whole, for its own day and budget');
  ok(day.spots.every(sp => p.spots[sp.i].id === DY.spotId(sp)), '3b the pack was solved for exactly the spots the generator deals');
  let same = true;
  for (const sp of day.spots) {
    const G = DY.game(sp), Ep = DY.packFor(p, K, sp);
    PT.seed(DY.seedOf(K, sp.i)); const E = PT.evaluate(G, G.hero, { budget: DY.BUDGET, mode: 'dcfr' });
    for (const o of E.opts) { const a = PT.grade(G, G.hero, E, o), b = PT.grade(G, G.hero, Ep, o); if (a.idx !== b.idx || a.bestI !== b.bestI || Math.abs(a.loss - b.loss) > 1e-4) same = false; }
  }
  ok(same, '3b every option of every spot grades the same from the pack as from a live solve');
  const other = Object.assign({}, day.spots[3], { hi: day.spots[3].hi + 1 });
  ok(DY.packFor(p, K, other) === null && DY.packFor(null, K, day.spots[0]) === null && DY.packFor(p, DY.addDays(K, 1), day.spots[0]) === null, '3b a pack is never used for another spot or day');
  const bad = JSON.parse(JSON.stringify(p)); bad.spots[2].E.res.base.pop();
  ok(!DY.packOk(bad, K), '3b a damaged pack is refused');
  ok(DY.packFor(p, K, Object.assign({}, day.spots[0], { i: 99 })) === null, '3b a spot outside the pack gets no grade (no crash)');
  let allOk = true, nP = 0, mixOk = true, actFree = true;
  for (const f of fs.readdirSync(path.join(D, 'daily')).filter(f => f.endsWith('.json'))) {
    const k = f.slice(0, 10), q = JSON.parse(fs.readFileSync(path.join(D, 'daily', f), 'utf8')), dd = DY.generate(k); nP++;
    if (!DY.packOk(q, k) || q.iters !== DY.BUDGET.maxIter || !dd.spots.every(sp => q.spots[sp.i].id === DY.spotId(sp))) { allOk = false; console.log('  bad pack', f); }
    const st = dd.spots.map(s => PT.SIT.find(x => x.id === s.sit).street);
    if (J(st) !== J([0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 3, 3]) || dd.spots.filter(s => s.fmt === 'mtt').length !== 4) { mixOk = false; console.log('  bad mix', k); }
    if (q.spots.some(x => x.E.res.act)) actFree = false;
  }
  ok(allOk, `3b every shipped pack is whole and solved for its day's spots (${nP} packs)`);
  ok(mixOk, '3b every packed day keeps the 6/4/3/2 street mix and 4 tournament spots');
  ok(actFree, '3b Daily Cup opponents are all regulars: GTO is the only grade (no exploit line to trap a player)');
  const dir = fs.readdirSync(path.join(D, 'daily')).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  ok(dir[0] === DY.EPOCH + '.json' && dir.length >= 60, `3b packs from the first cup on (${dir.length} days, to ${dir[dir.length - 1]})`);
}

/* ---------- 4. Ledger, points and crowns ---------- */
const dec = (v, loss = 0) => ({ v, loss, ch: 'Fold', best: 'Call 2bb' });
{
  const L = DY.empty(), now = 1e12;
  ok(DY.answer(L, K, 0, dec('best'), K, now).p[0][0] === 0, '4 an answer is recorded');
  DY.answer(L, K, 0, dec('blunder', 9), K, now + 1);
  ok(L.days[K].p[0][0] === 0, '4 the first answer to a spot counts');
  ok(DY.answer(L, K, 1.5, dec('best'), K, now) === null && L.days[K].p.length === 15, '4 a non-integer spot is refused');
  const L0 = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(L0, K, i, dec('best'), K, 0);
  ok(L0.days[K].done > 0, '4 a day finished at time 0 still counts as finished');
  ok(DY.answer(L, K, 15, dec('best'), K, now) === null && DY.answer(L, 'nope', 0, dec('best'), K, now) === null && DY.answer(L, K, 1, { v: 'x' }, K, now) === null, '4 bad spot, day or verdict refused');
  ok(DY.nextSpot(L.days[K]) === 1 && DY.nextSpot(undefined) === 0, '4 nextSpot is the first unanswered');
  for (let i = 1; i < 15; i++) DY.answer(L, K, i, dec(i < 10 ? 'best' : 'inacc', 0.1), K, now + i);
  const r = DY.result(L.days[K]);
  ok(r.done && r.pts === 10 * 3 + 5 * 2 && r.max === 45 && r.crown && r.on, '4 points 3/2/1/0; no mistake or blunder makes a crown');
  const L2 = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(L2, K, i, dec(i ? 'best' : 'mistake', 1), K, now);
  ok(!DY.result(L2.days[K]).crown && DY.result(L2.days[K]).pts === 43, '4 one mistake loses the crown');
  const L3 = DY.empty(); DY.answer(L3, K, 0, dec('best'), DY.addDays(K, 2), now);
  ok(L3.days[K].on === 0, '4 a day started after its date is practice');
  const L4 = DY.empty(); DY.answer(L4, K, 0, dec('best'), K, now);
  for (let i = 1; i < 15; i++) DY.answer(L4, K, i, dec('best'), DY.addDays(K, 1), now);
  ok(!DY.result(L4.days[K]).crown && DY.result(L4.days[K]).clean, '4 a clean day that does not count is no crown');
  ok(L4.days[K].done && L4.days[K].on === 0 && DY.trophies(L4, DY.addDays(K, 1)).days === 0, '4 a day started on time but finished the next day never counts');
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
  const L9 = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(L9, '2026-12-20', i, dec('best'), '2026-12-20', 1e12);
  const T9 = DY.trophies(L9, '2026-12-19');
  ok(DY.streaks(L9, '2026-12-19').cur === 0 && DY.streaks(L9, '2026-12-19').best === 0 && T9.crowns === 0 && T9.days === 0 && T9.now.pts === 0 && !T9.best, '5 a counted day ahead of today (another time zone) is ignored everywhere');
  ok(DY.trophies(L9, '2026-12-20').crowns === 1, '5 and counts once its day comes');
  const Lg = DY.empty(); for (let d = 0; d < 18; d++) { const k = DY.addDays('2027-01-01', d); for (let i = 0; i < 15; i++) DY.answer(Lg, k, i, dec('best'), k, 1e12); }
  const Mg = DY.month(Lg, '2027-01');
  ok(Mg.pts === 810 && Mg.cup === 'gold' && Mg.next === null, '5 Gold at 800 points, nothing further to reach');
  ok(DY.cupOf(250) === 'bronze' && DY.cupOf(500) === 'silver' && DY.cupOf(800) === 'gold' && DY.cupOf(249) === null, '5 Monthly Cup thresholds');
  const T = DY.trophies(L, '2026-12-22');
  ok(T.crowns === 4 && T.days === 5 && T.best.pts === 45 && T.now.ym === '2026-12' && T.months.length === 1, '5 the Trophy Case');
}

/* ---------- 6. Sharing and links ---------- */
{
  const L = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(L, K, i, dec(['best', 'inacc', 'mistake', 'blunder'][i % 4]), K, 1e12);
  const t = DY.shareText(L.days[K], K, 'https://x.test/#daily=' + K), lines = t.split('\n');
  ok(lines[0] === `Calculated Daily #${DY.cupNo(K)} · 24/45` && lines[1] === '🟩🟨🟧🟥🟩' && lines.length === 5 && lines[4].endsWith('#daily=' + K), '6 share text: score, 3x5 grid, link');
  ok(!/Fold|Call/.test(t), '6 share text never gives away an answer');
  const Lc = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(Lc, K, i, dec('best'), K, 1e12);
  const Lp = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(Lp, K, i, dec('best'), DY.addDays(K, 1), 1e12);
  const Lh = DY.empty(); DY.answer(Lh, K, 0, dec('best'), K, 1e12);
  ok(DY.shareText(Lc.days[K], K).startsWith(`Calculated Daily #${DY.cupNo(K)} · 45/45 👑`) && !DY.shareText(Lp.days[K], K).includes('👑') && DY.shareText(Lh.days[K], K).split('\n')[1] === '🟩⬜⬜⬜⬜', '6 share text: crown only when it counts; unplayed spots are blank');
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
  const z = JSON.parse(J(L)); z.days[K].done = 0; z.days[K].t = 0;
  const zs = DY.sanitize(z).days[K];
  ok(zs.done > 0 && zs.t === 0 && DY.nextSpot(zs) === -1 && DY.result(zs).done, '7 a full day without a finish time is finished, never stuck');
  const pre = JSON.parse(J(L)); pre.days['2026-12-01'] = pre.days[K]; pre.days['2026-12-19'] = { t: 1, on: 1, done: 0, p: Array(15).fill(null) };
  const ps = DY.sanitize(pre);
  ok(!ps.days['2026-12-01'] && !ps.days['2026-12-19'] && ps.days[K], '7 sanitize drops days before the first cup and days with no answer');
  ok(DY.answer(DY.empty(), '2026-12-01', 0, dec('best'), '2026-12-01', 1) === null, '7 no answers before the first cup');
  const sb = DY.sanitize(bad);
  ok(!sb.days[K] && !sb.days['2026-99-01'] && sb.days['2026-12-18'].p[1] === null, '7 sanitize drops bad days and bad answers');
  const A = DY.empty(); DY.answer(A, '2026-12-18', 1, dec('best'), '2026-12-18', 1e12);
  DY.merge(A, L);
  ok(A.days[K].done && A.days['2026-12-18'].p[0][0] === 2 && A.days['2026-12-18'].p[1][0] === 0, '7 merge: new days come in, unfinished days combine');
  const B = DY.empty(); for (let i = 0; i < 15; i++) DY.answer(B, K, i, dec('blunder', 5), K, 2e12);
  DY.merge(B, L);
  ok(B.days[K].p[0][0] === 0, '7 merge: of two finished days the earlier finish stays');
  const U = JSON.parse(J(L)); U.days[K].done = 0; U.days[K].t = 0; U.days[K].p[0] = [3, 9, 'x', 'y'];
  const R = JSON.parse(J(L)); DY.merge(R, U);
  ok(R.days[K].p[0][0] === 0 && R.days[K].done > 1, '7 merge: an undated finished day never replaces a real finish');
  const half = (from, to, on, t) => { const x = DY.empty(); for (let i = from; i < to; i++) DY.answer(x, K, i, dec('best'), on ? K : DY.addDays(K, 1), t); return x; };
  const M1 = half(0, 7, true, 0); M1.days[K].t = 0; const M2 = half(7, 15, true, 0); M2.days[K].t = 0;
  DY.merge(M1, M2);
  ok(M1.days[K].done && M1.days[K].on === 0 && M1.days[K].t === 0, '7 merge: a day finished by merging never counts, and no Infinity start time');
  const M3 = half(0, 3, true, 5), M4 = half(3, 6, false, 7); DY.merge(M3, M4);
  ok(M3.days[K].on === 0 && M3.days[K].t === 5 && !M3.days[K].done, '7 merge: a practice copy makes the day practice');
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
  ok(/\n\s+loss: \+decs\.loss\.toFixed\(3\), star: false, note: '',/.test(app), '8 saved hands keep loss, star and note');
  ok(/replay: !!\(e && e\.p\[nx\]\)/.test(app) && /if \(play\.replay\) \{ H\.saved = true; return; \}/.test(app), '8 an answered spot opens again as practice and its first answer stands');
  ok(/net: G\.over && play\.kind !== 'daily'/.test(app), '8 a Daily Cup hand stores no chip result');
  ok(/if \(play\.replay\) \{ H\.saved = true; return; \}[^\n]*\n\s*finishHand\(\);/.test(app), '8 a replayed spot is not saved to history again');
  ok(/if \(t === 'daily' && !o\.keepDay\) DV\.key = null;/.test(app) && /keepDay: true/.test(views), "8 the tab opens on today's cup; a link keeps its day");
  // gemini-review: generated packs are cut to one sample
  const gr = fs.readFileSync(path.join(__dirname, '..', 'tools', 'gemini-review', 'gemini-review.mjs'), 'utf8');
  const slim = new Function(gr.slice(gr.indexOf('const GENERATED'), gr.indexOf('\n}\n', gr.indexOf('function slimDiff')) + 3) + ';return slimDiff')();
  const fd = f => `diff --git a/${f} b/${f}\n+x\n`, code = fd('public/js/daily.js');
  ok(slim(code) === code && slim(code + fd('public/daily/2026-12-16.json')) === code + fd('public/daily/2026-12-16.json'), 'gemini-review slimDiff: 0 or 1 pack left as is');
  const many = slim(fd('public/daily/2026-12-16.json') + code + fd('public/daily/2026-12-17.json') + fd('public/daily/2026-12-18.json'));
  const body = 'diff --git a/tests/x.js b/tests/x.js\n+ " a/public/daily/2026-12-16.json "\n';
  const tricky = slim(body + fd('public/daily/2026-12-16.json') + fd('public/daily/2026-12-17.json'));
  ok(tricky === body + fd('public/daily/2026-12-16.json') + '\n[1 more generated files like the one above left out: public/daily/2026-12-17.json]\n', 'gemini-review slimDiff: a code diff that mentions a pack path stays once');
  ok(many.startsWith(code) && (many.match(/diff --git/g) || []).length === 2 && /2 more generated files/.test(many), 'gemini-review slimDiff: code first, one sample pack, the rest listed');
  ok(/catch\(\(\) => \{ DLY\.packs\.delete\(k\); return null; \}\)/.test(app), '8 a failed pack fetch is tried again on the next spot (a 404 is kept)');
  ok(/dailyPack\(pk\)\.then/.test(app) && /PT\.DAILY\.packFor\(p, pk, sp\)/.test(app), '8 a daily spot is graded from its pack when there is one');
  // backups: BK (extracted as t_sanity does) keeps a Daily Cup hand
  const grab = (src, re) => (src.match(re) || [''])[0], end = 'return { hand, run };\n})();', i0 = views.indexOf('const BK = (() => {'), i1 = views.indexOf(end);
  const BK = vm.runInNewContext([grab(app, /const VRANK = .*;/), grab(app, /const KIND = .*;/), grab(app, /const DRILL = .*;/), grab(views, /const OPP = .*;/), views.slice(i0, i1 + end.length), 'BK'].join('\n'), { PT, Date, Math, JSON, Number, Set, Object, Array, String, RegExp, isFinite, parseInt });
  const G = DY.game(day.spots[0]), rec = { id: 'hdaily1', t: 1e12, mode: 'daily', fmt: 'cash', n: G.n, label: 'Daily Cup #2 · spot 1', loss: 0.5, net: 0, star: false, note: '', dec: [{ ctx: 'Preflop: open first in', loss: 0.5, st: 0, v: 'inacc', ch: 'Fold', best: 'Raise to 2.5bb', hi: day.spots[0].hi, g: { v: 'inacc', opts: [{ label: 'Fold', kind: 'fold', ev: 0 }], facts: { n: G.n } } }], hand: JSON.parse(JSON.stringify(PT.handData(G))) };
  const b = BK.hand(rec);
  ok(b && b.mode === 'daily' && b.loss === 0.5 && b.dec.length === 1 && b.hand, '8 a Daily Cup hand survives a backup round trip');
}

/* ---------- 9. The page's fallback path: SOLVER.evaluate on the main thread (no pack) ---------- */
(async () => {
  const SV = PT.SOLVER_make ? PT.SOLVER_make({ forceMain: true, PT }) : globalThis.SOLVER_make({ forceMain: true, PT });
  const p = JSON.parse(fs.readFileSync(path.join(D, 'daily', K + '.json'), 'utf8'));
  let same = true;
  for (const i of [0, 5, 7, 11, 14]) {
    const sp = day.spots[i], G = DY.game(sp), Ep = DY.packFor(p, K, sp);
    PT.seed(12345); PT.rnd();
    const E = await SV.evaluate(G, G.hero, { seed: DY.seedOf(K, i), budget: DY.BUDGET, mode: 'dcfr' });
    for (const o of E.opts) { const a = PT.grade(G, G.hero, E, o), b = PT.grade(G, G.hero, Ep, o); if (a.idx !== b.idx || a.bestI !== b.bestI || Math.abs(a.loss - b.loss) > 1e-4) same = false; }
  }
  ok(same, '9 SOLVER.evaluate with the seed and budget grades like the pack, whatever the random state before');
  ok(/st = dly && SOLVER\.mode === 'main' \? PT\.rngState\(\) : null/.test(app) && (app.match(/if \(st\) PT\.seed\(st\);/g) || []).length === 2, "9 the main-thread fallback puts play's random stream back");
  finish();
})();
function finish() {
console.log(`\n${pass} passed, ${fail} failed (${((Date.now() - T0) / 1000).toFixed(1)}s)`);
if (fail) { console.log('Failed:\n  ' + failed.join('\n  ')); process.exit(1); }
}
