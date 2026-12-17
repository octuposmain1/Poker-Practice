/* Mastery Ladder, Boss Runs and the Blunder Queue (Wave 1.3, ADR-013). Pure logic on PT.LADDER (no DOM).
   The page keeps one ledger in localStorage "pdt-ladder" and in backups:
     { v: 1,
       les:  { 'tier.lesson': { done: t|0, e: { 'handId:decIdx': [loss bb, verdict 0 best|1 inacc|2 mistake|3 blunder, t hand, ed] } } },
       boss: { tier: { passed: t|0, runs: { runId: [pass 0|1, perDec, nDec, blunders, t, ed, accuracy] } } },
       q:    { 'handId:decIdx': { ctx, err, loss, box 1..5, due, n reviews, ok passes, t added, ed, run } },
       qx:   { 'handId:decIdx': t retired }, qr: retired count }
   Integrity (same rules as the Elo ledger): progress never comes from hand history, so deleting or evicting hands
   never removes it; an entry is keyed by its decision, so replaying a hand never counts twice; a deep regrade
   rewrites its own entry. Lessons and queue reviews are drills (unrated). Boss Runs are Rated + Exam pool runs judged
   only on accuracy (PT.ELO.accuracy, out of 100) and a blunder cap, never on chips won or finishing place. */
(function (root) {
'use strict';
const PT = root.PT;
const DAY = 864e5, WINDOW = 12, KEEP = 30, GOOD_MIN = 0.75, LES_BL = 1, Q_CAP = 200, QX_CAP = 2000, MAX_BL = 3;
const VR = { best: 0, inacc: 1, mistake: 2, blunder: 3 };
const IV = [0, 0, 1, 3, 7, 21]; // days until a box is due after the item moves into it (box 1: at once)
const fin = x => typeof x === 'number' && Number.isFinite(x);
const CASH = { fmt: 'cash', n: 6, depth: 100, stage: 'chip' };
/* Five tiers of three lessons. A lesson passes when, over the latest WINDOW decisions, at least GOOD_MIN were good
   (best line or inaccuracy, verdicts that already scale with the pot) with at most LES_BL blunder. boss.acc: the Boss
   Run gate, the run's accuracy out of 100 (with at most MAX_BL blunders). Lessons were set by simulating a reg-level
   hero (the reg bot, graded like a player; STATUS.md, W1.3). The accuracy bars (2026-12-17) come from 10 simulated
   runs per boss with the reg bot as hero (it scored 83-98, one 68 at tier 5; passes 42 of 50 with the blunder cap)
   and 8 with the calling station (63-93; passes 5 of 24): a flat 80 let the station through 15 of 24 times.
   boss.post: the flop and turn/river bosses also need that many decisions after the flop, so folding nearly every
   hand preflop can't pass them (a nit hero scored 92-98 at tiers 3-4 with 2-9 postflop decisions; the reg 4-15). */
const TIERS = [
  { t: 1, name: 'Preflop foundations', blurb: 'Open, defend your big blind, and answer an open raise.',
    boss: { pool: 'home', hands: 20, acc: 85 },
    les: [{ name: 'Opening when folded to you', sits: ['rfi'] }, { name: 'Big blind defence', sits: ['bbDefend'] }, { name: 'Facing an open raise', sits: ['vsOpen'] }] },
  { t: 2, name: 'Raised pots', blurb: 'Blind battles, squeezes, 3-bets and 4-bets.',
    boss: { pool: 'casino12', hands: 20, acc: 85 },
    les: [{ name: 'Blind vs blind and squeezes', sits: ['bvb', 'squeeze'] }, { name: 'Facing a 3-bet', sits: ['vs3bet'] }, { name: 'Facing a 4-bet', sits: ['vs4bet'] }] },
  { t: 3, name: 'Flop play', blurb: 'C-bets in and out of position, and defending against them.',
    boss: { pool: 'nl25', hands: 20, acc: 88, post: 6 },
    les: [{ name: 'C-bet in position', sits: ['cbetIP'] }, { name: 'C-bet out of position and 3-bet pots', sits: ['cbetOOP', 'threeBetPot'] }, { name: 'Facing c-bets and check-raises', sits: ['vsCbet', 'vsCheckRaise'] }] },
  { t: 4, name: 'Turn and river', blurb: 'Barrels, big turn decisions, value bets and bluff-catches.',
    boss: { pool: 'nl25', hands: 30, acc: 88, post: 10 },
    les: [{ name: 'Turn barrels and turn bets', sits: ['turnBarrel', 'vsTurnBet'] }, { name: 'River value and bluffs', sits: ['riverValue'] }, { name: 'River bluff-catching', sits: ['riverCatch'] }] },
  { t: 5, name: 'Short stacks and ICM', blurb: 'Push or fold, calling all-ins, and the money bubble.',
    boss: { pool: 'mtt_bubble', hands: 0, acc: 84 },
    les: [{ name: 'Push or fold', sits: ['pushfold'], table: { fmt: 'mtt', n: 9, depth: 40, stage: 'chip' } }, { name: 'Facing an all-in', sits: ['vsJam'], table: { fmt: 'mtt', n: 9, depth: 40, stage: 'chip' } }, { name: 'On the bubble', sits: ['pushfold', 'vsJam'], table: { fmt: 'mtt', n: 9, depth: 40, stage: 'bubble' } }] }
];
const lid = (t, l) => t + '.' + l;
const tierOf = t => TIERS.find(x => x.t === +t) || null;
const lessonOf = id => { const [t, l] = String(id).split('.').map(Number); const T = tierOf(t); return T && T.les[l - 1] ? Object.assign({ t, l, id: lid(t, l), tier: T }, T.les[l - 1]) : null; };
const LESSON_IDS = TIERS.flatMap(T => T.les.map((x, i) => lid(T.t, i + 1)));

function empty() { return { v: 1, les: {}, boss: {}, q: {}, qx: {}, qr: 0 }; }

/* ---------- Lessons ---------- */
/* PT.setupSpot options for one lesson hand: the lesson's own table, never the player's settings */
function lessonSpot(id, rnd) {
  const L = lessonOf(id); if (!L) return null;
  const tb = L.table || CASH, r = typeof rnd === 'function' ? rnd() : Math.random();
  const sit = L.sits[Math.min(L.sits.length - 1, Math.floor(r * L.sits.length))];
  return { mode: 'pick', format: tb.fmt, tableSize: tb.n, depth: tb.depth, stage: tb.stage, villainType: 'mix', ante: tb.fmt === 'mtt', rake: null, sit, heroPos: 'any' };
}
/* Record a lesson hand's decisions (and again after a deep regrade: same keys, rewritten). Returns true when the
   lesson passes with this hand. */
function lessonPut(Lg, id, rec, now) {
  if (!lessonOf(id) || !rec || !rec.id || !Array.isArray(rec.dec) || !rec.dec.length) return false;
  const x = Lg.les[id] || (Lg.les[id] = { done: 0, e: {} });
  rec.dec.forEach((d, k) => { if (d && fin(d.loss) && d.v in VR) x.e[rec.id + ':' + k] = [+d.loss.toFixed(3), VR[d.v], fin(rec.t) ? rec.t : now, now]; });
  const keys = Object.keys(x.e);
  if (keys.length > KEEP) keys.sort((a, b) => x.e[a][2] - x.e[b][2] || (a < b ? -1 : 1)).slice(0, keys.length - KEEP).forEach(k => delete x.e[k]);
  if (!x.done && lessonStat(Lg, id).pass) { x.done = now; return true; }
  return false;
}
/* Progress over the latest WINDOW decisions */
function lessonStat(Lg, id) {
  const x = Lg.les[id], T = lessonOf(id);
  const es = x ? Object.keys(x.e).sort((a, b) => x.e[b][2] - x.e[a][2] || (a < b ? 1 : -1)).slice(0, WINDOW).map(k => x.e[k]) : [];
  const n = es.length, good = n ? es.filter(e => e[1] <= 1).length / n : 0, bl = es.filter(e => e[1] === 3).length, loss = n ? es.reduce((s, e) => s + e[0], 0) / n : 0;
  const pass = !!T && n >= WINDOW && good >= GOOD_MIN - 1e-9 && bl <= LES_BL;
  return { n, need: WINDOW, good, bl, loss, pass, done: !!(x && x.done) || bossPassedFrom(Lg, T ? T.t : 99) };
}

/* ---------- Bosses ---------- */
function bossPassedFrom(Lg, t) { for (const T of TIERS) if (T.t >= t && Lg.boss[T.t] && Lg.boss[T.t].passed) return true; return false; }
function bossCfg(t) {
  const T = tierOf(t); if (!T || !PT.POOLS) return null;
  const c = PT.POOLS.runCfg(T.boss.pool); if (!c) return null;
  if (T.boss.hands && c.kind === 'cash') c.hands = T.boss.hands;
  if (T.boss.post && c.kind === 'cash') c.postMin = T.boss.post; // the session plays on (up to twice its hands) until this many decisions after the flop
  return Object.assign(c, { exam: true, rated: true, boss: T.t });
}
/* The gate, from the run and its graded decisions ([{v, loss}]). Only decision quality counts. */
function bossEval(run, decs) {
  const t = run && run.cfg && run.cfg.boss, T = tierOf(t);
  if (!T) return null;
  const ds = (decs || []).filter(d => d && fin(d.loss));
  const nDec = ds.length, loss = ds.reduce((s, d) => s + d.loss, 0), perDec = nDec ? loss / nDec : 0;
  const A = PT.ELO.accuracy([{ dec: ds }], 0), acc = A.acc == null ? 0 : Math.round(A.acc * 10) / 10; // judged as shown, to one decimal
  const post = ds.filter(d => (fin(d.st) ? d.st : fin(d.street) ? d.street : 0) >= 1).length, postMin = (run.cfg && run.cfg.postMin) || 0;
  const bl = ds.filter(d => d.v === 'blunder').length, minDec = run.kind === 'cash' ? Math.round(0.75 * (run.cfg.hands || 20)) : 15;
  let why = '';
  if (run.status === 'ended') why = 'The run was ended early.';
  else if (run.status !== 'done') why = 'The run is not finished.';
  else if (nDec < minDec) why = `It needs at least ${minDec} graded decisions (you made ${nDec}).`;
  else if (post < postMin) why = `It needs at least ${postMin} decisions after the flop (you made ${post}). Folding almost every hand before the flop can't pass this boss.`;
  else if (acc < T.boss.acc || bl > MAX_BL) why = [acc < T.boss.acc ? `Your accuracy was ${acc.toFixed(1)}; the bar is ${T.boss.acc}.` : '', bl > MAX_BL ? `${bl} blunders; at most ${MAX_BL} are allowed.` : ''].filter(Boolean).join(' ');
  const full = run.status === 'done' && nDec >= minDec && post >= postMin; // a score worth keeping: a finished run with enough decisions
  return { t: T.t, pass: !why, why, acc, full, perDec, nDec, post, postMin, bl, bar: T.boss.acc, minDec, maxBl: MAX_BL };
}
/* Record (or re-record after a regrade) a finished boss run. Returns the evaluation. */
function bossPut(Lg, run, decs, now) {
  const r = bossEval(run, decs);
  if (!r || run.status === 'live') return r;
  const b = Lg.boss[r.t] || (Lg.boss[r.t] = { passed: 0, runs: {} });
  // a run judged by the earlier bb-per-decision rule (6 fields) keeps that verdict, even after a late regrade
  if (b.runs[run.id] && b.runs[run.id].length === 6) return Object.assign(r, { pass: b.runs[run.id][0] === 1 });
  // field 7 is the accuracy, or null for ended or short runs, so they never show as the best try
  b.runs[run.id] = [r.pass ? 1 : 0, +r.perDec.toFixed(3), r.nDec, r.bl, fin(run.tEnd) ? run.tEnd : now, now, r.full ? r.acc : null];
  if (r.pass && !b.passed) b.passed = now;
  const ids = Object.keys(b.runs);
  if (ids.length > 50) ids.sort((a, c) => b.runs[a][4] - b.runs[c][4]).slice(0, ids.length - 50).forEach(k => delete b.runs[k]);
  return r;
}

/* ---------- Ladder state for the Train view ---------- */
function tierState(Lg, t) {
  const T = tierOf(t); if (!T) return null;
  const lessons = T.les.map((x, i) => Object.assign({ id: lid(T.t, i + 1), name: x.name, sits: x.sits }, lessonStat(Lg, lid(T.t, i + 1))));
  const b = Lg.boss[T.t], runs = b ? Object.values(b.runs) : [];
  const bossPassed = !!(b && b.passed), done = bossPassedFrom(Lg, T.t);
  const unlocked = T.t === 1 || bossPassedFrom(Lg, T.t - 1);
  return { t: T.t, name: T.name, blurb: T.blurb, boss: T.boss, lessons, lessonsDone: lessons.every(x => x.done), bossPassed, done, unlocked,
    tries: runs.length, bestAcc: runs.some(r => fin(r[6])) ? Math.max(...runs.filter(r => fin(r[6])).map(r => r[6])) : null };
}
const ladder = Lg => TIERS.map(T => tierState(Lg, T.t));

/* ---------- Blunder Queue ---------- */
const reviewable = v => v === 'mistake' || v === 'blunder';
/* Add or drop a hand's decisions after it is saved or regraded. Drills (and so queue reviews) never feed it. */
function qSync(Lg, rec, now) {
  if (!rec || !rec.id || rec.mode === 'drill' || !Array.isArray(rec.dec)) return 0;
  let c = 0;
  rec.dec.forEach((d, k) => {
    const key = rec.id + ':' + k, it = Lg.q[key];
    if (d && reviewable(d.v)) {
      if (it) { it.loss = +d.loss.toFixed(3); it.ctx = d.ctx || ''; it.err = d.err || null; it.ed = now; c++; }
      else if (!Lg.qx[key]) { Lg.q[key] = { ctx: d.ctx || '', err: d.err || null, loss: +(+d.loss || 0).toFixed(3), box: 1, due: now, n: 0, ok: 0, t: fin(rec.t) ? rec.t : now, ed: now, run: rec.run || null }; c++; }
    } else if (it) { delete Lg.q[key]; c++; }
  });
  if (c) qCap(Lg);
  return c;
}
/* Keep at most Q_CAP items: the smallest losses go first */
function qCap(Lg) {
  const keys = Object.keys(Lg.q);
  if (keys.length <= Q_CAP) return;
  keys.sort((a, b) => Lg.q[a].loss - Lg.q[b].loss || Lg.q[a].t - Lg.q[b].t).slice(0, keys.length - Q_CAP).forEach(k => delete Lg.q[k]);
}
/* Items due now, biggest losses first. has(key) says whether the decision's hand still exists and may be shown. */
function qDue(Lg, now, has) {
  return Object.keys(Lg.q).filter(k => Lg.q[k].due <= now && (!has || has(k))).sort((a, b) => Lg.q[b].loss - Lg.q[a].loss || (a < b ? -1 : 1));
}
function qNext(Lg, now, has) {
  const ks = Object.keys(Lg.q).filter(k => !has || has(k));
  return ks.length ? Math.min(...ks.map(k => Lg.q[k].due)) : null;
}
/* Same cards first; from box 3 the same line with new cards, so the review tests the idea, not the memory */
const drillType = it => it && it.box >= 3 ? 'newcards' : 'exact';
/* A review: best or inaccuracy passes (next box, or retired after box 5); otherwise back to box 1, due tomorrow */
function qReview(Lg, key, pass, now) {
  const it = Lg.q[key]; if (!it) return null;
  it.n++; it.ed = now;
  if (pass) {
    it.ok++;
    if (it.box >= 5) { delete Lg.q[key]; retire(Lg, key, now); return { retired: true, box: 5 }; }
    it.box++; it.due = now + IV[it.box] * DAY;
  } else { it.box = 1; it.due = now + DAY; }
  return { retired: false, box: it.box, due: it.due };
}
function retire(Lg, key, now) {
  Lg.qx[key] = now; Lg.qr = (Lg.qr || 0) + 1;
  const ks = Object.keys(Lg.qx);
  if (ks.length > QX_CAP) ks.sort((a, b) => Lg.qx[a] - Lg.qx[b]).slice(0, ks.length - QX_CAP).forEach(k => delete Lg.qx[k]);
}
/* Drop items whose hand no longer exists (deleted or evicted): they can't be drilled */
function qPrune(Lg, has) { let c = 0; for (const k of Object.keys(Lg.q)) if (!has(k)) { delete Lg.q[k]; c++; } return c; }
const passOf = v => v === 'best' || v === 'inacc';

/* ---------- Backup ---------- */
const okKey = k => typeof k === 'string' && k.length <= 64 && /^[\w.-]+:\d{1,2}$/.test(k);
const num = (x, lo, hi) => fin(x) && x >= lo && x <= hi;
function sanitize(x) {
  const L = empty();
  if (!x || typeof x !== 'object' || x.v !== 1) return L;
  if (x.les && typeof x.les === 'object') for (const id of LESSON_IDS) {
    const s = x.les[id]; if (!s || typeof s !== 'object') continue;
    const o = { done: num(s.done, 0, 1e15) ? s.done : 0, e: {} };
    if (s.e && typeof s.e === 'object') for (const k of Object.keys(s.e).slice(0, 500)) { const e = s.e[k]; if (okKey(k) && Array.isArray(e) && num(e[0], 0, 1e4) && [0, 1, 2, 3].includes(e[1]) && num(e[2], 0, 1e15) && num(e[3], 0, 1e15)) o.e[k] = [e[0], e[1], e[2], e[3]]; }
    const ks = Object.keys(o.e); if (ks.length > KEEP) ks.sort((a, b) => o.e[a][2] - o.e[b][2]).slice(0, ks.length - KEEP).forEach(k => delete o.e[k]);
    L.les[id] = o;
  }
  if (x.boss && typeof x.boss === 'object') for (const T of TIERS) {
    const b = x.boss[T.t]; if (!b || typeof b !== 'object') continue;
    const o = { passed: num(b.passed, 0, 1e15) ? b.passed : 0, runs: {} };
    if (b.runs && typeof b.runs === 'object') for (const id of Object.keys(b.runs).slice(0, 50)) { const r = b.runs[id]; if (typeof id === 'string' && id.length <= 40 && Array.isArray(r) && (r[0] === 0 || r[0] === 1) && num(r[1], 0, 1e4) && num(r[2], 0, 1e5) && num(r[3], 0, 1e5) && num(r[4], 0, 1e15) && num(r[5], 0, 1e15)) o.runs[id] = r.length >= 7 ? r.slice(0, 6).concat([num(r[6], 0, 100) ? r[6] : null]) : r.slice(0, 6); }
    L.boss[T.t] = o;
  }
  if (x.q && typeof x.q === 'object') for (const k of Object.keys(x.q).slice(0, 1000)) {
    const it = x.q[k];
    if (!okKey(k) || !it || typeof it !== 'object' || !num(it.box, 1, 5) || it.box % 1 || !num(it.due, 0, 1e15) || !num(it.loss, 0, 1e4)) continue;
    L.q[k] = { ctx: String(it.ctx || '').slice(0, 80), err: it.err ? String(it.err).slice(0, 60) : null, loss: it.loss, box: it.box, due: it.due,
      n: num(it.n, 0, 1e5) ? it.n | 0 : 0, ok: num(it.ok, 0, 1e5) ? it.ok | 0 : 0, t: num(it.t, 0, 1e15) ? it.t : 0, ed: num(it.ed, 0, 1e15) ? it.ed : 0,
      run: typeof it.run === 'string' && it.run.length <= 40 ? it.run : null };
  }
  if (x.qx && typeof x.qx === 'object') for (const k of Object.keys(x.qx).slice(0, QX_CAP)) if (okKey(k) && num(x.qx[k], 0, 1e15)) L.qx[k] = x.qx[k];
  for (const k of Object.keys(L.qx)) delete L.q[k];
  L.qr = num(x.qr, 0, 1e7) ? x.qr | 0 : 0;
  qCap(L);
  return L;
}
/* Merge an imported ledger into ours: newer entries win, a passed lesson or boss stays passed, retired stays retired */
function merge(a, b) {
  b = sanitize(b);
  for (const id of Object.keys(b.les)) {
    const s = b.les[id], o = a.les[id] || (a.les[id] = { done: 0, e: {} });
    if (s.done && (!o.done || s.done < o.done)) o.done = s.done;
    for (const k of Object.keys(s.e)) if (!o.e[k] || s.e[k][3] > o.e[k][3]) o.e[k] = s.e[k];
    const ks = Object.keys(o.e); if (ks.length > KEEP) ks.sort((p, q) => o.e[p][2] - o.e[q][2]).slice(0, ks.length - KEEP).forEach(k => delete o.e[k]);
  }
  for (const t of Object.keys(b.boss)) {
    const s = b.boss[t], o = a.boss[t] || (a.boss[t] = { passed: 0, runs: {} });
    if (s.passed && (!o.passed || s.passed < o.passed)) o.passed = s.passed;
    for (const id of Object.keys(s.runs)) if (!o.runs[id] || s.runs[id][5] > o.runs[id][5]) o.runs[id] = s.runs[id];
  }
  for (const k of Object.keys(b.qx)) if (!a.qx[k]) { a.qx[k] = b.qx[k]; delete a.q[k]; }
  for (const k of Object.keys(b.q)) if (!a.qx[k] && (!a.q[k] || b.q[k].ed > a.q[k].ed)) a.q[k] = b.q[k];
  a.qr = Math.max(a.qr || 0, b.qr || 0);
  qCap(a);
  return a;
}

root.PT.LADDER = { TIERS, WINDOW, GOOD_MIN, LES_BL, MAX_BL, IV, Q_CAP, lid, lessonOf, tierOf, empty, lessonSpot, lessonPut, lessonStat, bossCfg, bossEval, bossPut, bossPassedFrom,
  tierState, ladder, qSync, qDue, qNext, qReview, qPrune, drillType, passOf, sanitize, merge };
})(typeof window !== 'undefined' ? window : globalThis);
