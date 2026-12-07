/* Core: cards, fast 5-7 card evaluator, combos, hand classes, RNG. Works in browser and Node. */
(function (G) {
'use strict';
const PT = G.PT || (G.PT = {});
const RANKS = '23456789TJQKA', SUITS = 'shdc';
const RANK_NAME = ['deuce', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'jack', 'queen', 'king', 'ace'];
const RANK_PL = ['deuces', 'threes', 'fours', 'fives', 'sixes', 'sevens', 'eights', 'nines', 'tens', 'jacks', 'queens', 'kings', 'aces'];

/* ---------- RNG (xorshift32) ---------- */
/* Initial seed: crypto when available; otherwise mix the clock with 32-bit integer maths (Math.imul keeps every bit,
   where a float multiply of Date.now() loses the low bits). seed() still makes runs repeatable. */
function mix32(h) { h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35); return (h ^ (h >>> 16)) >>> 0; }
function initialSeed() {
  try { const c = G.crypto; if (c && c.getRandomValues) { const a = new Uint32Array(1); c.getRandomValues(a); if (a[0]) return a[0]; } } catch (e) { /* fall through */ }
  const t = Date.now(), hr = typeof performance !== 'undefined' && performance.now ? Math.floor(performance.now() * 1000) : 0;
  return mix32(Math.imul((t >>> 0) ^ 0x9e3779b9, 2654435761) ^ Math.imul(Math.floor(t / 4294967296) + hr, 0x27d4eb2d)) || 1;
}
let rs = initialSeed();
function rnd() { rs ^= rs << 13; rs >>>= 0; rs ^= rs >>> 17; rs ^= rs << 5; rs >>>= 0; return rs / 4294967296; }
function seed(s) { rs = (s >>> 0) || 1; }
/* the generator's state, so code that has to draw (the worker's warm-up) can put it back with seed(state) */
function rngState() { return rs; }
function rint(n) { return (rnd() * n) | 0; }
function pick(arr) { return arr[rint(arr.length)]; }

/* ---------- Evaluator ---------- */
const POPC = new Uint8Array(8192), STR = new Int8Array(8192);
for (let m = 0; m < 8192; m++) {
  let c = 0, x = m; while (x) { x &= x - 1; c++; } POPC[m] = c;
  STR[m] = -1;
  for (let h = 12; h >= 4; h--) { const need = 31 << (h - 4); if ((m & need) === need) { STR[m] = h; break; } }
  if (STR[m] < 0 && (m & 0x100F) === 0x100F) STR[m] = 3;
}
const CNT = new Uint8Array(13);
function hb(m) { return 31 - Math.clz32(m); }
function top5(m) { while (POPC[m] > 5) m &= m - 1; return m; }
/* Returns comparable integer score: category in bits 20-23. */
function evalCards(cs, n) {
  let m0 = 0, m1 = 0, m2 = 0, m3 = 0, all = 0;
  CNT.fill(0);
  for (let i = 0; i < n; i++) {
    const c = cs[i], r = c >> 2, b = 1 << r;
    switch (c & 3) { case 0: m0 |= b; break; case 1: m1 |= b; break; case 2: m2 |= b; break; default: m3 |= b; }
    CNT[r]++; all |= b;
  }
  let fm = 0;
  if (POPC[m0] >= 5) fm = m0; else if (POPC[m1] >= 5) fm = m1; else if (POPC[m2] >= 5) fm = m2; else if (POPC[m3] >= 5) fm = m3;
  if (fm) { const s = STR[fm]; if (s >= 0) return 0x800000 | s; }
  let q = -1, t = -1, t2 = -1, p = -1, p2 = -1;
  for (let r = 12; r >= 0; r--) {
    const k = CNT[r];
    if (k === 4) q = r;
    else if (k === 3) { if (t < 0) t = r; else if (t2 < 0) t2 = r; }
    else if (k === 2) { if (p < 0) p = r; else if (p2 < 0) p2 = r; }
  }
  if (q >= 0) return 0x700000 | (q << 4) | hb(all & ~(1 << q));
  if (t >= 0 && (p >= 0 || t2 >= 0)) return 0x600000 | (t << 4) | Math.max(p, t2);
  if (fm) return 0x500000 | top5(fm);
  { const s = STR[all]; if (s >= 0) return 0x400000 | s; }
  if (t >= 0) { let m = all & ~(1 << t); const k1 = hb(m); m &= ~(1 << k1); return 0x300000 | (t << 8) | (k1 << 4) | hb(m); }
  if (p >= 0 && p2 >= 0) return 0x200000 | (p << 8) | (p2 << 4) | hb(all & ~(1 << p) & ~(1 << p2));
  if (p >= 0) { let m = all & ~(1 << p); const k1 = hb(m); m &= ~(1 << k1); const k2 = hb(m); m &= ~(1 << k2); return 0x100000 | (p << 12) | (k1 << 8) | (k2 << 4) | hb(m); }
  return top5(all);
}
const BUF7 = new Uint8Array(7);
function eval2b(a, b, board) { BUF7[0] = a; BUF7[1] = b; const n = board.length; for (let i = 0; i < n; i++) BUF7[i + 2] = board[i]; return evalCards(BUF7, n + 2); }
const CAT_NAME = ['High card', 'Pair', 'Two pair', 'Three of a kind', 'Straight', 'Flush', 'Full house', 'Four of a kind', 'Straight flush'];
function describe(score) {
  const cat = score >> 20;
  switch (cat) {
    case 8: return (score & 15) === 12 ? 'Royal flush' : 'Straight flush, ' + RANK_NAME[score & 15] + ' high';
    case 7: return 'Four ' + RANK_PL[(score >> 4) & 15];
    case 6: return 'Full house, ' + RANK_PL[(score >> 4) & 15] + ' full of ' + RANK_PL[score & 15];
    case 5: return 'Flush, ' + RANK_NAME[hb(score & 0x1fff)] + ' high';
    case 4: return 'Straight, ' + RANK_NAME[score & 15] + ' high';
    case 3: return 'Three ' + RANK_PL[(score >> 8) & 15];
    case 2: return 'Two pair, ' + RANK_PL[(score >> 8) & 15] + ' and ' + RANK_PL[(score >> 4) & 15];
    case 1: return 'Pair of ' + RANK_PL[(score >> 12) & 15];
    default: return RANK_NAME[hb(score & 0x1fff)][0].toUpperCase() + RANK_NAME[hb(score & 0x1fff)].slice(1) + ' high';
  }
}

/* ---------- Cards ---------- */
function cardStr(c) { return RANKS[c >> 2] + SUITS[c & 3]; }
function parseCard(t) {
  t = String(t).trim().replace(/^10/, 'T');
  if (t.length !== 2) return -1;
  const r = RANKS.indexOf(t[0].toUpperCase()), s = SUITS.indexOf(t[1].toLowerCase());
  return r < 0 || s < 0 ? -1 : r * 4 + s;
}
function parseCards(str) {
  const s = String(str).replace(/10/g, 'T').replace(/[\s,]+/g, '');
  if (s.length % 2) return null;
  const out = [];
  for (let i = 0; i < s.length; i += 2) { const c = parseCard(s.substr(i, 2)); if (c < 0 || out.includes(c)) return null; out.push(c); }
  return out;
}

/* ---------- Combos & classes ---------- */
const NC = 1326, CA = new Uint8Array(NC), CB = new Uint8Array(NC), CCL = new Uint8Array(NC), CIDX = new Int16Array(2704).fill(-1);
function classOf(a, b) {
  const ra = a >> 2, rb = b >> 2, hi = Math.max(ra, rb), lo = Math.min(ra, rb), i = 12 - hi, j = 12 - lo;
  if (hi === lo) return i * 13 + i;
  return (a & 3) === (b & 3) ? i * 13 + j : j * 13 + i;
}
{ let k = 0; for (let a = 51; a >= 0; a--) for (let b = a - 1; b >= 0; b--) { CA[k] = a; CB[k] = b; CIDX[a * 52 + b] = CIDX[b * 52 + a] = k; CCL[k] = classOf(a, b); k++; } }
function className(id) {
  const i = (id / 13) | 0, j = id % 13;
  if (i === j) return RANKS[12 - i] + RANKS[12 - i];
  return i < j ? RANKS[12 - i] + RANKS[12 - j] + 's' : RANKS[12 - j] + RANKS[12 - i] + 'o';
}
function classSize(id) { const i = (id / 13) | 0, j = id % 13; return i === j ? 6 : i < j ? 4 : 12; }
const CLASS_COMBOS = []; for (let c = 0; c < 169; c++) CLASS_COMBOS.push([]);
for (let k = 0; k < NC; k++) CLASS_COMBOS[CCL[k]].push(k);
function classIsSuited(id) { const i = (id / 13) | 0, j = id % 13; return i < j; }
function classIsPair(id) { const i = (id / 13) | 0, j = id % 13; return i === j; }
/* ranks (0=2..12=A) of class: [hi, lo] */
function classRanks(id) { const i = (id / 13) | 0, j = id % 13; return i <= j ? [12 - i, 12 - j] : [12 - j, 12 - i]; }
function parseClass(s) {
  s = String(s).trim().toUpperCase();
  const m = /^([2-9TJQKA])([2-9TJQKA])([SO]?)$/.exec(s); if (!m) return -1;
  let a = RANKS.indexOf(m[1]), b = RANKS.indexOf(m[2]); if (a < b) [a, b] = [b, a];
  const i = 12 - a, j = 12 - b;
  if (a === b) return m[3] ? -1 : i * 13 + i;
  if (m[3] === 'S') return i * 13 + j;
  if (m[3] === 'O') return j * 13 + i;
  return -1;
}
function comboStr(k) { return cardStr(CA[k]) + cardStr(CB[k]); }

Object.assign(PT, {
  RANKS, SUITS, RANK_NAME, RANK_PL, rnd, seed, rngState, rint, pick, STR, POPC,
  evalCards, eval2b, describe, CAT_NAME, cardStr, parseCard, parseCards,
  NC, CA, CB, CCL, CIDX, classOf, className, classSize, CLASS_COMBOS, classIsSuited, classIsPair, classRanks, parseClass, comboStr
});
})(typeof window !== 'undefined' ? window : globalThis);
