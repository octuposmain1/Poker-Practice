/* The Daily Cup (Wave 2.1, ADR-014): one identical set of 15 decision spots per calendar day for every player, graded
   from a build-time pack (public/daily/YYYY-MM-DD.json, tools/build_daily.js: seeded, iteration-only budget) so every
   device gets the same grades. A day past the pack is graded on the device with the same seed and budget,
   plus Wordle-style points, a shareable grid and a Trophy Case (Daily Crowns, streaks, Monthly Cups) kept apart from Elo.
   Pure logic on PT.DAILY (no DOM). Generating a day seeds PT.rnd from a hashed (date, spot, try) key and puts the
   previous generator state back afterwards, so normal play's random stream is untouched.
   The page keeps one ledger in localStorage "pdt-daily" and in backups:
     { v: 1, days: { 'YYYY-MM-DD': { t first answer, on 1 if started on its own day, done t|0,
                                     p: [ [verdict 0-3, loss bb, chosen label, best label] | null  x15 ] } } } */
(function (root) {
'use strict';
const PT = root.PT;
const N = 15, EPOCH = '2026-12-16', DAY = 864e5, PTS = [3, 2, 1, 0], VR = { best: 0, inacc: 1, mistake: 2, blunder: 3 };
const CUPS = [['gold', 800], ['silver', 500], ['bronze', 250]];
const GLYPH = ['🟩', '🟨', '🟧', '🟥'];
/* The grading budget: iteration-bound only (no clock), so a slow device grades a spot exactly like a fast one */
const BUDGET = { maxMs: 1e9, lockMs: 1e9, maxIter: 300, minIter: 0, lockMinIter: 0 };
/* Street mix of a day: 6 preflop, 4 flop, 3 turn, 2 river; formats per slot */
const POOL = {
  pre: ['rfi', 'vsOpen', 'bbDefend', 'bvb', 'squeeze', 'vs3bet', 'vs4bet'],
  short: ['pushfold', 'vsJam'],
  flop: ['cbetIP', 'cbetOOP', 'vsCbet', 'vsCheckRaise', 'threeBetPot'],
  turn: ['turnBarrel', 'vsTurnBet'],
  river: ['riverValue', 'riverCatch']
};
const PLAN = ['pre', 'pre', 'pre', 'pre', 'short', 'short', 'flop', 'flop', 'flop', 'flop', 'turn', 'turn', 'turn', 'river', 'river'];
const STAGES = ['chip', 'bubble', 'final'];
/* A slot whose situation can't be dealt falls back to a dependable one of the same street */
const FALLBACK = { pre: 'rfi', short: 'pushfold', flop: 'cbetIP', turn: 'turnBarrel', river: 'riverValue' };

/* ---------- Dates ---------- */
const KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad = n => String(n).padStart(2, '0');
function dayKey(d) { d = d || new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function keyValid(k) { const m = KEY_RE.exec(String(k || '')); if (!m) return false; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]; }
const utc = k => { const m = KEY_RE.exec(k); return Date.UTC(+m[1], +m[2] - 1, +m[3]); };
function addDays(k, n) { const d = new Date(utc(k) + n * DAY); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
const diffDays = (a, b) => Math.round((utc(a) - utc(b)) / DAY);
const cupNo = k => diffDays(k, EPOCH) + 1;

/* ---------- Generation ---------- */
/* FNV-1a, then a murmur finaliser: well-spread 32-bit seeds (xorshift starts poorly from small seeds) */
function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return (h >>> 0) || 1;
}
/* A small generator of our own for the day's plan (never PT.rnd) */
function mulberry(a) { return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
/* The 15 slots of a day: situation, format and stage */
function slots(k) {
  const r = mulberry(hash32('plan|' + k)), pick = a => a[Math.floor(r() * a.length)], bag = {};
  /* draw situations without replacement inside each group (refilled when empty), so a day repeats as little as possible */
  const draw = g => { if (!bag[g] || !bag[g].length) bag[g] = POOL[g].slice(); return bag[g].splice(Math.floor(r() * bag[g].length), 1)[0]; };
  const mtt = new Set([4, 5]); // the two short-stack slots are tournaments
  const others = [0, 1, 2, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14];
  while (mtt.size < 4) mtt.add(others[Math.floor(r() * others.length)]);
  return PLAN.map((g, i) => {
    const fmt = mtt.has(i) ? 'mtt' : 'cash';
    return { i, g, sit: draw(g), fmt, stage: fmt === 'mtt' ? (g === 'short' ? pick(['chip', 'bubble']) : pick(STAGES)) : 'chip' };
  });
}
/* Play scripted and bot actions until the hero is to act (or the hand ends) */
function toHero(G) {
  for (let g = 0; !G.over && g < 200; g++) {
    if (G.toAct === G.hero && G.phase !== 'script') return true;
    const a = PT.stepAction(G); if (!a) return !G.over && G.toAct === G.hero;
    PT.act(G, a.i, a.kind, a.to);
  }
  return false;
}
/* One spot, as a saved-hand-like deal that PT.drillHand(…, 'exact') rebuilds exactly */
function makeSpot(k, s, salt = '', tries = 12) {
  for (let a = 0; a < tries; a++) {
    PT.seed(hash32(`spot|${k}|${s.i}|${salt}${a}`));
    let G;
    try {
      G = PT.setupSpot({ mode: 'pick', sit: s.sit, format: s.fmt, tableSize: s.fmt === 'mtt' ? 9 : 6, depth: 100, stage: s.stage, villainType: 'reg', ante: s.fmt === 'mtt', rake: null, heroPos: 'any' });
    } catch (e) { continue; }
    if (!G || G.meta.sit !== s.sit || !toHero(G)) continue;
    PT.dealHoles(G);
    const hd = PT.handData(G), used = new Uint8Array(52);
    for (const c of hd.board) used[c] = 1;
    for (const x of hd.holes) if (x) { used[x[0]] = 1; used[x[1]] = 1; }
    const board = hd.board.slice();
    while (board.length < 5) { const c = PT.rint(52); if (!used[c]) { used[c] = 1; board.push(c); } }
    hd.board = board;
    return { i: s.i, sit: s.sit, fmt: s.fmt, stage: s.stage, label: G.meta.sitLabel || s.sit, hi: hd.acts.length, hand: hd };
  }
  return null;
}
/* The whole day. PT.rnd's state is put back as it was. */
function generate(k) {
  if (!keyValid(k)) return null;
  const st = PT.rngState();
  try {
    const spots = [];
    for (const s of slots(k)) {
      // a situation that can't be dealt falls back to a dependable one of the same street (new deals, chip stage),
      // and as a last resort to a cash open: a day never has a hole
      const sp = makeSpot(k, s) || makeSpot(k, Object.assign({}, s, { sit: FALLBACK[s.g], stage: 'chip' }), 'f', 40) ||
        (s.g === 'short' ? null : makeSpot(k, Object.assign({}, s, { sit: FALLBACK[s.g], fmt: 'cash', stage: 'chip' }), 'c', 40)) || makeSpot(k, Object.assign({}, s, { sit: 'rfi', fmt: 'cash', stage: 'chip' }), 'z', 400);
      if (!sp) throw new Error('daily: no spot for ' + k + ' #' + s.i);
      spots.push(sp);
    }
    return { v: 1, key: k, no: cupNo(k), spots };
  } finally { PT.seed(st); }
}
/* A spot's game at the hero's decision (scripted actions applied) */
function game(spot) {
  const rec = { hand: spot.hand, dec: [{ hi: spot.hi }], sit: spot.sit, label: spot.label };
  const st = PT.rngState();
  try { const G = PT.drillHand(rec, 'exact', 0); toHero(G); return G; } finally { PT.seed(st); }
}
/* The solver seed of a spot */
const seedOf = (k, i) => hash32(`grade|${k}|${i}`);
/* A spot's fingerprint: a pack's grade is used only for the very spot it was solved for */
const spotId = sp => hash32(JSON.stringify([sp.sit, sp.fmt, sp.stage, sp.hi, sp.hand])).toString(36);
/* An evaluation as a pack stores it: what grading and the grade panel read, numbers to 6 significant digits */
const rnd6 = (k, v) => typeof v === 'number' && !Number.isInteger(v) ? +v.toPrecision(6) : v;
function packE(E) {
  const o = {};
  for (const k of Object.keys(E)) if (!['ctx', 'handoff', 'look', 'lazy', 'where', 'remote', 'rt'].includes(k)) o[k] = E[k];
  return JSON.parse(JSON.stringify(o, rnd6));
}
/* A pack file is used only when it is the day it says, with one evaluation per spot */
function packOk(p, k) {
  return !!(p && p.v === 1 && p.key === k && Array.isArray(p.spots) && p.spots.length === N &&
    p.spots.every((s, i) => s && s.i === i && typeof s.id === 'string' && s.E && Array.isArray(s.E.opts) && s.E.opts.length && s.E.res && Array.isArray(s.E.res.base) && s.E.res.base.length === s.E.opts.length));
}
/* The pack's evaluation for a spot, or null (no pack, or the spot it was solved for is not this one) */
function packFor(p, k, sp) {
  if (!packOk(p, k) || !sp) return null;
  const x = p.spots[sp.i];
  return x && x.id === spotId(sp) ? JSON.parse(JSON.stringify(x.E)) : null;
}

/* ---------- Ledger ---------- */
function empty() { return { v: 1, days: {} }; }
/* The first answer to a spot counts; a finished day is locked. Returns the day entry. */
function answer(L, k, i, d, today, now) {
  if (!keyValid(k) || k < EPOCH || !Number.isInteger(i) || i < 0 || i >= N || !d || !(d.v in VR)) return null;
  const e = L.days[k] || (L.days[k] = { t: now, on: k === today ? 1 : 0, done: 0, p: Array(N).fill(null) });
  if (e.done || e.p[i]) return e;
  if (k !== today) e.on = 0; // a cup counts only when every answer comes on its own day
  e.p[i] = [VR[d.v], Math.max(0, +(+d.loss || 0).toFixed(3)), String(d.ch || '').slice(0, 60), String(d.best || '').slice(0, 60)];
  if (e.p.every(Boolean)) e.done = now || 1;
  return e;
}
const nextSpot = e => e ? e.p.findIndex(x => !x) : 0;
function result(e) {
  if (!e) return null;
  const ps = e.p.filter(Boolean), pts = ps.reduce((s, x) => s + PTS[x[0]], 0), loss = ps.reduce((s, x) => s + x[1], 0);
  return { n: ps.length, pts, max: N * 3, loss, done: !!e.done, clean: !!e.done && ps.every(x => x[0] <= 1), crown: !!e.done && !!e.on && ps.every(x => x[0] <= 1), on: !!e.on, grid: e.p.map(x => x ? x[0] : -1) };
}
/* Trophies count days finished and started on their own day */
const counts = e => !!(e && e.done && e.on);
function streaks(L, today) {
  const ks = Object.keys(L.days).filter(k => k <= today && counts(L.days[k])).sort(); // a day ahead of today (another time zone) never counts yet
  let best = 0, run = 0, prev = null;
  for (const k of ks) { run = prev && diffDays(k, prev) === 1 ? run + 1 : 1; best = Math.max(best, run); prev = k; }
  // the current streak is alive if the last counted day is today or yesterday
  let cur = 0;
  if (prev && diffDays(today, prev) <= 1) { cur = 1; for (let i = ks.length - 1; i > 0 && diffDays(ks[i], ks[i - 1]) === 1; i--) cur++; }
  return { cur, best };
}
function cupOf(pts) { for (const [c, min] of CUPS) if (pts >= min) return c; return null; }
function month(L, ym, today) {
  let pts = 0, days = 0, crowns = 0;
  for (const k of Object.keys(L.days)) if (k.slice(0, 7) === ym && (!today || k <= today) && counts(L.days[k])) { const r = result(L.days[k]); pts += r.pts; days++; if (r.crown) crowns++; }
  return { ym, pts, days, crowns, cup: cupOf(pts), next: CUPS.slice().reverse().find(([, min]) => pts < min) || null };
}
function trophies(L, today) {
  const ks = Object.keys(L.days).filter(k => k <= today && counts(L.days[k])); // a day ahead of today (another time zone) counts once it comes
  const rs = ks.map(k => Object.assign({ k }, result(L.days[k])));
  const months = [...new Set(ks.map(k => k.slice(0, 7)))].sort().reverse().map(ym => month(L, ym, today));
  const best = rs.reduce((b, r) => !b || r.pts > b.pts || (r.pts === b.pts && r.loss < b.loss) ? r : b, null);
  return { crowns: rs.filter(r => r.crown).length, days: rs.length, streak: streaks(L, today), months, best, now: month(L, today.slice(0, 7), today) };
}

/* ---------- Sharing ---------- */
function shareText(e, k, url) {
  const r = result(e); if (!r) return '';
  const rows = [0, 5, 10].map(a => r.grid.slice(a, a + 5).map(v => v < 0 ? '⬜' : GLYPH[v]).join(''));
  return `Calculated Daily #${cupNo(k)} · ${r.pts}/${r.max}${r.crown ? ' 👑' : ''}\n${rows.join('\n')}${url ? '\n' + url : ''}`;
}
/* "#daily=2026-12-20&s=4" → { key, s } (s: a spot index, or null) */
function parseLink(hash) {
  const m = /^#?daily=(\d{4}-\d{2}-\d{2})(?:&s=(\d{1,2}))?$/.exec(String(hash || ''));
  if (!m || !keyValid(m[1])) return null;
  const s = m[2] != null ? +m[2] - 1 : null;
  return { key: m[1], s: s != null && s >= 0 && s < N ? s : null };
}

/* ---------- Backup ---------- */
const fin = x => typeof x === 'number' && Number.isFinite(x);
function sanitize(x) {
  const L = empty();
  if (!x || typeof x !== 'object' || x.v !== 1 || !x.days || typeof x.days !== 'object') return L;
  for (const k of Object.keys(x.days).slice(0, 4000)) {
    const e = x.days[k];
    if (!keyValid(k) || k < EPOCH || !e || typeof e !== 'object' || !Array.isArray(e.p) || e.p.length !== N) continue;
    const p = e.p.map(a => Array.isArray(a) && [0, 1, 2, 3].includes(a[0]) && fin(a[1]) && a[1] >= 0 && a[1] < 1e4 ? [a[0], a[1], String(a[2] || '').slice(0, 60), String(a[3] || '').slice(0, 60)] : null);
    if (!p.some(Boolean)) continue; // a day with no answer is no day
    const all = p.every(Boolean);
    const t = fin(e.t) && e.t > 0 ? e.t : 0;
    L.days[k] = { t, on: e.on === 1 ? 1 : 0, done: all ? (fin(e.done) && e.done > 0 ? e.done : t || 1) : 0, p };
  }
  return L;
}
/* Merge an imported ledger: a finished day beats an unfinished one; two finished days keep the earlier finish */
function merge(a, b) {
  b = sanitize(b);
  for (const k of Object.keys(b.days)) {
    const x = b.days[k], y = a.days[k];
    if (!y) { a.days[k] = x; continue; }
    if (y.done && x.done) { if (x.done > 1 && (y.done <= 1 || x.done < y.done)) a.days[k] = x; continue; } // an undated finish (1) never beats a real one
    if (x.done) { a.days[k] = x; continue; }
    if (y.done) continue;
    // both unfinished: keep each spot's first answer. Counts only if both copies do; one finished by merging never counts.
    for (let i = 0; i < N; i++) if (!y.p[i] && x.p[i]) y.p[i] = x.p[i];
    y.on = y.on && x.on ? 1 : 0;
    const ts = [y.t, x.t].filter(t => t > 0); y.t = ts.length ? Math.min(...ts) : 0;
    if (y.p.every(Boolean)) { y.done = Date.now(); y.on = 0; }
  }
  return a;
}

root.PT.DAILY = { N, EPOCH, PTS, GLYPH, CUPS, dayKey, keyValid, addDays, diffDays, cupNo, hash32, slots, generate, game, toHero, BUDGET, seedOf, spotId, packE, packOk, packFor,
  empty, answer, nextSpot, result, streaks, month, cupOf, trophies, shareText, parseLink, sanitize, merge };
})(typeof window !== 'undefined' ? window : globalThis);
