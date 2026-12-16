/* Decision Elo, move glyphs, plain-English takeaways, dual-curve series and the chips/bb display units.
   Pure logic on PT.ELO (no DOM); the page keeps the ledger in localStorage "pdt-elo" and in backups.

   The rating is a replay of a permanent ledger, one entry per rated decision, keyed "handId:decIdx":
     entry = [t (hand time), lb (EV lost vs balanced, bb), la (EV lost vs the table, bb, or null), p (pot, bb),
              g (table-exploit gain captured, bb, or 0), ed (when the entry was last written)]
   - Only hands of rated runs write entries (finishHand), and a deep regrade of a decision overwrites its own entry
     (applyDeep), so a regrade gives exactly the rating the deep grade would have given at once.
   - Deleting hands or runs, the history cap, replays, drills and re-imported hands never touch it: a rating can't be
     raised by deleting a bad session or by repeating a spot.
   - Past CAP entries the oldest are folded into base {r, pk, n, t}, keeping the ledger small.
   Scoring per decision (constants pinned by tests/t_elo.js):
     tol = max(0.05, 1% of the pot)                      the "best" band of verdictOf
     floor = lb <= tol                                   GTO-optimal: never loses rating
     eff = floor ? 0 : la != null ? min(lb, la) : lb     EV lost, crediting real exploits of the table
     q = exp(-eff / max(1, 0.1 * pot))                   decision quality in (0, 1]
     E = 1 / (1 + 10^((PAR - R) / 400))                  the quality expected at rating R; PAR ≈ 759 puts a
                                                         typical player's 0.8 at 1000 (0.5 at 759, 0.95 at ~1270)
     w = clamp(pot / 10, 0.3, 1)                         small pots move the rating less
     delta = K * w * (q - E) + bonus, K = 32 for the first 50 rated decisions then 12,
     bonus = min(4, 2 * gain) for a captured exploit (gain >= 0.15bb, la <= tol); floor ⇒ delta >= 0.
   Results never enter, so a bad beat on a good line still gains and a lucky punt still loses. */
(function (root) {
'use strict';
const PT = root.PT;
const START = 1000, PAR = 1000 - 400 * Math.log10(4), PROV = 50, K1 = 32, K2 = 12, CAP = 6000, BONUS_MAX = 4, EXPLOIT_MIN = 0.15;
const fin = x => typeof x === 'number' && Number.isFinite(x);
const tol = p => Math.max(0.05, 0.01 * (fin(p) ? p : 0));

/* One view over a live decision (app.js gradeOf + choose) and a saved one (packDec, with slimD under g) */
function norm(d) {
  if (!d || typeof d !== 'object') return null;
  const g = d.g && typeof d.g === 'object' ? d.g : d;
  const opts = Array.isArray(g.opts) ? g.opts : [];
  const idx = fin(g.idx) ? g.idx : fin(d.idx) ? d.idx : 0;
  const bestI = typeof d.best === 'number' ? d.best : fin(g.best) ? g.best : -1;
  const p = fin(g.potBB) ? g.potBB : fin(d.potBB) ? d.potBB : fin(d.pot) ? d.pot : 0;
  const ex = g.exploit || d.exploit || null;
  return {
    opts, idx, bestI, p, loss: Math.max(0, fin(d.loss) ? d.loss : 0), v: d.v || g.v || 'best',
    ch: typeof d.ch === 'string' ? d.ch : opts[idx] ? opts[idx].label : '',
    best: typeof d.best === 'string' ? d.best : opts[bestI] ? opts[bestI].label : '',
    ctx: d.ctx || g.ctx || '', err: d.err != null ? d.err : g.err != null ? g.err : null,
    st: fin(d.st) ? d.st : fin(d.street) ? d.street : fin(g.street) ? g.street : 0,
    exploit: ex && fin(ex.gain) ? { label: String(ex.label || ''), gain: ex.gain, lossAct: fin(ex.lossAct) ? ex.lossAct : null } : null
  };
}
/* EV lost against the table's real styles: only when every comparable option has a finite vs. Table EV */
function actLoss(n) {
  if (!n || !n.opts[n.idx]) return null;
  const cand = n.opts.map((o, i) => i).filter(i => !n.opts[i].custom || i === n.idx);
  if (!cand.length || !cand.every(i => fin(n.opts[i].act))) return null;
  const top = Math.max(...cand.map(i => n.opts[i].act));
  return Math.max(0, top - n.opts[n.idx].act);
}
/* The ledger inputs of one decision: [lb, la, p, g] */
function inputs(d) {
  const n = norm(d); if (!n) return null;
  const t = tol(n.p), la = actLoss(n);
  const chose = n.exploit && n.exploit.gain >= EXPLOIT_MIN && la != null && la <= t && (n.opts[n.idx] && n.opts[n.idx].label === n.exploit.label || n.loss > t);
  return [r3(n.loss), la == null ? null : r3(la), Math.round(n.p * 10) / 10, chose ? r3(n.exploit.gain) : 0];
}
const r3 = x => Math.round(x * 1000) / 1000;
function quality(lb, la, p) {
  const floor = lb <= tol(p), eff = floor ? 0 : la != null ? Math.min(lb, la) : lb;
  return { q: Math.exp(-eff / Math.max(1, 0.1 * p)), floor, eff };
}
/* Accuracy out of 100 over saved hands since t0: the mean decision quality q against balanced play (the rating's
   q with the EV given away measured against balanced opponents only) × 100, plus how many decisions got each verdict */
function accuracy(hands, t0) {
  let s = 0, n = 0, hn = 0;
  const v = { best: 0, inacc: 0, mistake: 0, blunder: 0 };
  for (const h of hands || []) {
    if (!h || !Array.isArray(h.dec) || (t0 && !(h.t >= t0))) continue;
    let any = 0;
    for (const d of h.dec) {
      const x = inputs(d); if (!x) continue;
      s += quality(x[0], null, x[2]).q; n++; any = 1;
      const k = norm(d).v; if (k in v) v[k]++;
    }
    hn += any;
  }
  return { acc: n ? 100 * s / n : null, n, hands: hn, v };
}
const expected = R => 1 / (1 + Math.pow(10, (PAR - R) / 400));
/* The rating change of one decision at rating R after n rated decisions */
function delta(R, n, lb, la, p, g) {
  const { q, floor } = quality(lb, la, p);
  const K = n < PROV ? K1 : K2, w = Math.max(0.3, Math.min(1, p / 10));
  let d = K * w * (q - expected(R)) + (g > 0 ? Math.min(BONUS_MAX, 2 * g) : 0);
  if (floor && d < 0) d = 0;
  return d;
}

/* ---------- Ledger ---------- */
const empty = () => ({ v: 1, base: { r: START, pk: START, n: 0, t: 0 }, e: {} });
const KEY = /^[\w-]{1,48}:\d{1,3}$/;
const splitKey = k => { const i = k.lastIndexOf(':'); return [k.slice(0, i), +k.slice(i + 1)]; };
function order(L) {
  return Object.keys(L.e).sort((a, b) => {
    const x = L.e[a], y = L.e[b];
    if (x[0] !== y[0]) return x[0] - y[0];
    const [ha, ka] = splitKey(a), [hb, kb] = splitKey(b);
    return ha < hb ? -1 : ha > hb ? 1 : ka - kb;
  });
}
/* Write a rated hand's decisions (new hand or regrade); false when the hand is unrated */
function put(L, rec, now) {
  if (!L || !rec || !rec.rated || !Array.isArray(rec.dec) || typeof rec.id !== 'string') return false;
  let ch = false;
  rec.dec.forEach((d, k) => {
    const x = inputs(d); if (!x) return;
    const key = rec.id + ':' + k, old = L.e[key];
    if (old && old[1] === x[0] && old[2] === x[1] && old[3] === x[2] && old[4] === x[3]) return;
    L.e[key] = [fin(rec.t) ? rec.t : now, ...x, now]; ch = true;
  });
  return ch;
}
/* Replay the ledger: the rating, its peak, the count, and each decision's change and the rating after it */
function replay(L) {
  L = L || empty();
  let r = L.base.r, pk = L.base.pk, n = L.base.n;
  const start = r, deltas = {}, series = [];
  for (const k of order(L)) {
    const e = L.e[k], d = delta(r, n, e[1], e[2], e[3], e[4]);
    r += d; n++; if (r > pk) pk = r;
    deltas[k] = { d, r }; series.push({ k, t: e[0], r });
  }
  return { r, pk, n, start, deltas, series };
}
/* Fold the oldest entries into base once there are more than cap */
function compact(L, cap) {
  cap = cap || CAP;
  const keys = order(L); if (keys.length <= cap) return false;
  let { r, pk, n, t } = L.base;
  for (const k of keys.slice(0, keys.length - cap)) {
    const e = L.e[k]; r += delta(r, n, e[1], e[2], e[3], e[4]); n++; if (r > pk) pk = r; t = Math.max(t, e[0]); delete L.e[k];
  }
  L.base = { r, pk, n, t };
  return true;
}
/* A ledger from storage or a backup, keeping only well-formed entries */
function sanitize(x) {
  const L = empty();
  if (!x || typeof x !== 'object' || Array.isArray(x)) return L;
  const b = x.base && typeof x.base === 'object' ? x.base : {};
  const num = (v, lo, hi, d) => fin(v) ? Math.max(lo, Math.min(hi, v)) : d;
  L.base = { r: num(b.r, 0, 5000, START), pk: num(b.pk, 0, 5000, START), n: Math.round(num(b.n, 0, 1e7, 0)), t: num(b.t, 0, 1e14, 0) };
  if (L.base.pk < L.base.r) L.base.pk = L.base.r;
  const e = x.e && typeof x.e === 'object' && !Array.isArray(x.e) ? x.e : {};
  let c = 0;
  for (const k of Object.keys(e)) {
    if (c >= 20000) break;
    const v = e[k];
    if (!KEY.test(k) || !Array.isArray(v) || v.length !== 6) continue;
    const [t, lb, la, p, g, ed] = v;
    if (!fin(t) || t < 0 || !fin(lb) || lb < 0 || lb > 1e5 || !(la === null || (fin(la) && la >= 0 && la <= 1e5)) || !fin(p) || p < 0 || p > 1e5 || !fin(g) || g < 0 || g > 1e4 || !fin(ed)) continue;
    L.e[k] = [t, lb, la, p, g, ed]; c++;
  }
  return L;
}
/* Merge an imported ledger: per entry the later write wins; the base that has folded more decisions wins, and
   entries older than it are left out (they are already inside it) */
function merge(A, B) {
  const L = sanitize(A), I = sanitize(B);
  if (I.base.n > L.base.n) L.base = I.base;
  for (const k of Object.keys(I.e)) {
    const x = I.e[k], l = L.e[k];
    if (!l || x[5] > l[5]) L.e[k] = x;
  }
  if (L.base.n > 0) for (const k of Object.keys(L.e)) if (L.e[k][0] <= L.base.t) delete L.e[k];
  return L;
}

/* ---------- Move glyphs and takeaways ---------- */
const GLYPH = {
  exploit: { g: '!!', label: 'Exploit', cls: 'exploit' }, best: { g: '★', label: 'Best', cls: 'best' }, good: { g: '✓', label: 'Good', cls: 'good' },
  inacc: { g: '?!', label: 'Inaccuracy', cls: 'inacc' }, mistake: { g: '?', label: 'Mistake', cls: 'mistake' }, blunder: { g: '??', label: 'Blunder', cls: 'blunder' }
};
/* The glyph of a decision; the stored verdict (v in VRANK) is never changed */
function glyph(d) {
  const n = norm(d); if (!n) return GLYPH.best;
  const x = inputs(d);
  if (x && x[3] > 0) return GLYPH.exploit;
  if (n.v === 'best') return GLYPH.best;
  if (n.v === 'inacc') return n.loss <= Math.max(0.2, 0.02 * n.p) ? GLYPH.good : GLYPH.inacc;
  return GLYPH[n.v] || GLYPH.inacc;
}
const HINT = {
  'Folding too much': 'This hand has enough equity or fold equity to continue.',
  'Calling too loosely': 'The price is too high for what this hand wins.',
  'Raising when you should fold': 'This hand is too weak to raise here; letting it go costs less.',
  'Too aggressive': 'Raising builds a pot this hand does not want.',
  'Too passive': 'This hand gains more by betting or raising.',
  'Bet sizing': 'The idea is right but the size is off.'
};
const amt = x => (Math.abs(x - Math.round(x)) < 0.05 ? String(Math.round(x)) : x.toFixed(x < 1 ? 2 : 1)) + 'bb';
const lc = s => s ? s.charAt(0).toLowerCase() + s.slice(1) : s;
/* One plain-English line for a decision, from the grade alone (no coach needed) */
function takeaway(d) {
  const n = norm(d); if (!n) return '';
  const G = glyph(d), where = n.ctx ? n.ctx.replace(/^(Preflop|Flop|Turn|River): /, '$1, ').toLowerCase() : 'this spot';
  const ch = n.ch || 'your play', best = n.best || 'the best play', hint = n.err && HINT[n.err] ? ' ' + HINT[n.err] : '';
  const share = n.p > 0 ? Math.round(n.loss / n.p * 100) : 0;
  switch (G.cls) {
    case 'exploit': return `${ch} exploits this opponent: it gains ${amt(n.exploit ? n.exploit.gain : 0)} over the balanced line (${lc(best)}) against how they play.`;
    case 'best': return n.ch && n.best && n.ch !== n.best ? `${ch} is as good as ${lc(best)} here (${where}).` : `${ch} is the best play here (${where}).`;
    case 'good': return `${ch} is fine: ${lc(best)} is only ${amt(n.loss)} better (${where}).`;
    case 'inacc': return `${best} is better than ${lc(ch)} by ${amt(n.loss)} (${where}).${hint}`;
    case 'mistake': return `Mistake: ${lc(best)} instead of ${lc(ch)} saves ${amt(n.loss)}${share ? `, ${share}% of the pot` : ''} (${where}).${hint}`;
    default: return `Blunder: ${lc(ch)} loses ${amt(n.loss)} against ${lc(best)}${share ? `, ${share}% of the pot` : ''} (${where}).${hint}`;
  }
}

/* ---------- Dual curve series ---------- */
/* A run's bankroll (run.graph: cash net bb, tournament stack bb, one point per hand from the start) and the rating
   after each hand; elo is null when none of the run's hands are rated in the ledger */
function runSeries(run, hands, S) {
  const bank = Array.isArray(run && run.graph) ? run.graph.slice() : [];
  const byRh = new Map();
  for (const h of hands || []) if (h && h.run === run.id && h.rh && Array.isArray(h.dec)) byRh.set(h.rh, h);
  let cur = null, first = null;
  const after = new Array(bank.length).fill(null);
  for (let i = 1; i < bank.length; i++) {
    const h = byRh.get(i);
    if (h) for (let k = 0; k < h.dec.length; k++) { const x = S && S.deltas[h.id + ':' + k]; if (x) { if (first == null) first = x.r - x.d; cur = x.r; } }
    after[i] = cur;
  }
  if (first == null) return { bank, elo: null };
  let last = first;
  const elo = after.map((v, i) => { if (i === 0) return first; if (v != null) last = v; return last; });
  return { bank, elo };
}
/* Career: rated hands in time order, cumulative net bb and the rating after each, from a start point */
function careerSeries(hands, S) {
  const rated = (hands || []).filter(h => h && h.rated && Array.isArray(h.dec) && S && h.dec.some((d, k) => S.deltas[h.id + ':' + k])).sort((a, b) => a.t - b.t);
  if (!rated.length) return { bank: [], elo: [] };
  const f = rated[0], k0 = f.dec.findIndex((d, k) => S.deltas[f.id + ':' + k]), x0 = S.deltas[f.id + ':' + k0];
  const bank = [0], elo = [x0.r - x0.d];
  let net = 0, r = elo[0];
  for (const h of rated) {
    net += fin(h.net) ? h.net : 0;
    for (let k = 0; k < h.dec.length; k++) { const x = S.deltas[h.id + ':' + k]; if (x) r = x.r; }
    bank.push(Math.round(net * 100) / 100); elo.push(r);
  }
  return { bank, elo };
}
/* SVG paths for two aligned series on their own scales: a (left axis) and b (right axis, nulls skipped).
   Never NaN: empty series give empty paths, one point a dot, a flat series a range of ±1. */
function dualPaths(a, b, W, H, pad) {
  pad = pad || { l: 48, r: 48, t: 14, b: 26 };
  a = (a || []).map(v => fin(v) ? v : null); b = (b || []).map(v => fin(v) ? v : null);
  const N = Math.max(a.length, b.length);
  const range = (s, zero) => {
    const v = s.filter(x => x != null); if (!v.length) return null;
    let lo = Math.min(...v), hi = Math.max(...v);
    if (zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
    const m = (hi - lo) * 0.08; return { lo: lo - m, hi: hi + m };
  };
  const ra = range(a, true), rb = range(b, false);
  const w = Math.max(1, W - pad.l - pad.r), h = Math.max(1, H - pad.t - pad.b);
  const X = i => pad.l + (N > 1 ? w * i / (N - 1) : w / 2);
  const Y = (v, r) => pad.t + h * (1 - (v - r.lo) / (r.hi - r.lo));
  const path = (s, r) => {
    if (!r) return '';
    let d = '', pen = false;
    s.forEach((v, i) => { if (v == null) { pen = false; return; } d += (pen ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v, r).toFixed(1); pen = true; });
    if (N === 1 && d) d += 'h0.1';
    return d;
  };
  return { pa: path(a, ra), pb: path(b, rb), ra, rb, N, X, Ya: v => Y(v, ra), Yb: v => Y(v, rb) };
}

/* ---------- Display units (ADR-009): engine and storage stay in bb / chips at 1bb = 100 ---------- */
/* ctx: { unit: 'bb' | 'chips', cash: bool, usd: dollars per big blind (cash; default 2), bbc: tournament big blind in chips or null }.
   Cash shows the pool's stakes (pools.js usd) or $1/$2 (1bb = $2); tournaments show level chips (bbc, or 200 when the hand has no level). */
function money(bb, ctx, suffix) {
  if (!fin(bb)) bb = 0;
  if (!ctx || ctx.unit !== 'chips') { const a = Math.abs(bb - Math.round(bb)) < 0.05 ? String(Math.round(bb)) : bb.toFixed(Math.abs(bb) < 1 ? 2 : 1); return a + (suffix ? 'bb' : ''); }
  const s = bb < 0 ? '-' : '', x = Math.abs(bb);
  if (ctx.cash) { const v = x * (fin(ctx.usd) && ctx.usd > 0 ? ctx.usd : 2); return s + '$' + (Math.abs(v - Math.round(v)) < 0.005 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2)); }
  return s + Math.round(x * (fin(ctx.bbc) && ctx.bbc > 0 ? ctx.bbc : 200)).toLocaleString('en-US');
}
/* Every "12.5bb" in a display string, in the chosen unit (labels from evaluate.js, grade text) */
function units(text, ctx) {
  if (!ctx || ctx.unit !== 'chips' || typeof text !== 'string') return text;
  const conv = t => t.replace(/(\d+(?:\.\d+)?)bb\b/g, (m, x) => money(+x, ctx, true));
  if (text.indexOf('<') < 0) return conv(text);
  /* HTML: only the text between tags; tags (attributes) and <textarea> contents (the user's own notes) stay as written */
  let out = '', i = 0, inTa = false;
  const re = /<\/?([a-zA-Z][\w-]*)\b[^>]*>|<!--[\s\S]*?-->/g;
  let m;
  while ((m = re.exec(text))) {
    const seg = text.slice(i, m.index);
    out += inTa ? seg : conv(seg);
    out += m[0];
    if (m[1] && m[1].toLowerCase() === 'textarea') inTa = m[0][1] !== '/';
    i = re.lastIndex;
  }
  const tail = text.slice(i);
  return out + (inTa ? tail : conv(tail));
}

PT.ELO = { START, PAR, PROV, K1, K2, CAP, EXPLOIT_MIN, tol, norm, actLoss, inputs, quality, accuracy, expected, delta, empty, put, replay, compact, sanitize, merge, GLYPH, glyph, takeaway, runSeries, careerSeries, dualPaths, money, units };
})(typeof window !== 'undefined' ? window : globalThis);
