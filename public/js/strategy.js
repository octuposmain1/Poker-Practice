/* Strategy: preflop equity matrix, hand ranking, player types, preflop & postflop policies,
   board tables (hand strength + draws), ICM and realization. Pure functions over "views". */
(function (G) {
'use strict';
const PT = G.PT;
const BB = 100;
const sig = x => 1 / (1 + Math.exp(-x));
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;

/* ---------- Preflop equity matrix & ranking ---------- */
let EQ = null, SIZE = null, PCT = null, RANK = null, EQR = null;
function init() {
  if (EQ) return;
  // eqdata.js: the exact table's pairs A < B as 16-bit equity × 65535, little-endian; B vs A = 1 − that, A vs A = 1/2
  const b64 = PT.EQ_TRI16;
  const bin = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
  EQ = new Float32Array(28561);
  let o = 0;
  for (let a = 0; a < 169; a++) {
    EQ[a * 169 + a] = 0.5;
    for (let b = a + 1; b < 169; b++, o += 2) { const v = (bin.charCodeAt(o) | (bin.charCodeAt(o + 1) << 8)) / 65535; EQ[a * 169 + b] = v; EQ[b * 169 + a] = 1 - v; }
  }
  SIZE = new Float32Array(169);
  for (let c = 0; c < 169; c++) SIZE[c] = PT.classSize(c);
  EQR = new Float32Array(169);
  for (let a = 0; a < 169; a++) { let s = 0; for (let b = 0; b < 169; b++) s += SIZE[b] * EQ[a * 169 + b]; EQR[a] = s / 1326; }
  // equity vs a strong (top ~20%) range, then blend with playability
  const ord0 = [...Array(169).keys()].sort((x, y) => EQR[y] - EQR[x]);
  const top = new Float32Array(169); let cum = 0;
  for (const c of ord0) { if (cum < 0.2 * 1326) top[c] = 1; cum += SIZE[c]; }
  const score = new Float32Array(169);
  for (let a = 0; a < 169; a++) {
    let s = 0, n = 0;
    for (let b = 0; b < 169; b++) if (top[b]) { s += SIZE[b] * EQ[a * 169 + b]; n += SIZE[b]; }
    const [hi, lo] = PT.classRanks(a), gap = hi - lo, suited = PT.classIsSuited(a), pair = hi === lo;
    let bonus = 0;
    if (suited) bonus += 0.022;
    if (!pair) { if (gap === 1) bonus += 0.014; else if (gap === 2) bonus += 0.008; else if (gap === 3) bonus += 0.003; if (hi === 12 && lo <= 3 && suited) bonus += 0.01; if (suited && gap <= 2 && lo >= 2 && hi < 12) bonus += 0.012; }
    if (!pair && !suited && hi < 9 && gap > 1) bonus -= 0.02;
    score[a] = 0.4 * EQR[a] + 0.6 * (s / n) + bonus;
  }
  RANK = [...Array(169).keys()].sort((x, y) => score[y] - score[x]);
  PCT = new Float32Array(169); cum = 0;
  for (const c of RANK) { PCT[c] = (cum + SIZE[c] / 2) / 1326; cum += SIZE[c]; }
}
function eqClass(a, b) { init(); return EQ[a * 169 + b]; }
/* class-level equity of every class vs a class-weight range (only the classes flagged in `only`, when given) */
function eqVsRangeAll(w, only) {
  init();
  const out = new Float32Array(169); let tot = 0;
  for (let b = 0; b < 169; b++) tot += w[b] * SIZE[b];
  if (tot <= 0) return out.fill(0.5);
  for (let a = 0; a < 169; a++) { if (only && !only[a]) continue; let s = 0; const r = a * 169; for (let b = 0; b < 169; b++) if (w[b] > 0) s += w[b] * SIZE[b] * EQ[r + b]; out[a] = s / tot; }
  return out;
}
/* hero combo equity vs class range, with card removal */
function availCounts(h1, h2) {
  const av = new Float32Array(169);
  for (let k = 0; k < PT.NC; k++) { const a = PT.CA[k], b = PT.CB[k]; if (a !== h1 && a !== h2 && b !== h1 && b !== h2) av[PT.CCL[k]]++; }
  return av;
}
function eqComboVsRange(cls, av, w) {
  init(); let s = 0, t = 0; const r = cls * 169;
  for (let b = 0; b < 169; b++) { const x = w[b] * av[b]; if (x > 0) { s += x * EQ[r + b]; t += x; } }
  return t > 0 ? s / t : 0.5;
}
function rangeWidth(w) { init(); let s = 0; for (let c = 0; c < 169; c++) s += w[c] * SIZE[c]; return s / 1326; }

/* ---------- Player types ---------- */
/* over: how far a loose style's extra calls outlast the bet's size (see overKeep): larger keeps them longer */
const TYPES = {
  reg:     { label: 'Reg', blurb: 'Solid, balanced regular', open: 1, threeB: 1, call: 1, fourB: 1, jam: 1, limp: 0, jamAdj: 0, bluff: 1, cont: 1, raiseV: 1, raiseD: 1, size: 1, tAdj: 0 },
  station: { label: 'Calling station', blurb: 'Calls far too much, rarely raises or bluffs', open: 1.15, threeB: 0.45, call: 1.7, fourB: 0.5, jam: 0.8, limp: 0.5, jamAdj: -0.07, bluff: 0.35, cont: 1.45, raiseV: 0.4, raiseD: 0.2, size: 0.75, tAdj: -0.13, over: 1.6 },
  nit:     { label: 'Nit', blurb: 'Plays few hands, folds too much, bets mean strength', open: 0.6, threeB: 0.6, call: 0.65, fourB: 0.8, jam: 0.7, limp: 0, jamAdj: 0.05, bluff: 0.35, cont: 0.75, raiseV: 0.8, raiseD: 0.3, size: 0.9, tAdj: 0.08 },
  maniac:  { label: 'Maniac', blurb: 'Raises and bluffs far too often', open: 1.7, threeB: 2.4, call: 1.2, fourB: 2.2, jam: 1.5, limp: 0, jamAdj: -0.05, bluff: 2.3, cont: 1.1, raiseV: 1.4, raiseD: 2.2, size: 1.3, tAdj: -0.04, over: 1.2 }
};

/* ---------- Preflop widths ---------- */
const RFI_W = [0, 0.46, 0.43, 0.27, 0.21, 0.17, 0.145, 0.125, 0.11];
function rfiWidth(nb, n, ante) {
  let w = n === 2 ? 0.8 : RFI_W[Math.min(nb, 8)] || 0.11;
  if (ante) w *= 1.12;
  return Math.min(w, 0.95);
}
const PUSH_T = [[2, 1], [3, 0.95], [5, 0.85], [7, 0.72], [10, 0.57], [12, 0.5], [15, 0.42], [20, 0.33], [25, 0.28], [40, 0.2]];
function pushWidth(eff, nb, ante) {
  let b = 0.2;
  for (let i = 0; i < PUSH_T.length - 1; i++) {
    const [x0, y0] = PUSH_T[i], [x1, y1] = PUSH_T[i + 1];
    if (eff <= x0) { b = y0; break; }
    if (eff <= x1) { b = y0 + (y1 - y0) * (eff - x0) / (x1 - x0); break; }
  }
  let w = b / (1 + 0.55 * Math.max(0, nb - 1));
  if (ante) w *= 1.45;
  return Math.min(w, 1);
}
function soft(pct, w) { if (w <= 0) return 0; const s = 0.006 + 0.035 * w; return sig((w - pct) / s); }
const BLUFF3 = new Set(['A5s', 'A4s', 'A3s', 'A2s', 'K9s', 'Q9s', 'J9s', 'T8s', '98s', '87s', '76s', '65s', '54s'].map(s => PT.parseClass(s)));
// blocker 4-bet bluffs, filled tier by tier: suited wheel aces, then small suited kings, then small suited queens
const BLUFF4 = [['A5s', 'A4s', 'A3s', 'A2s'], ['K5s', 'K4s', 'K3s', 'K2s'], ['Q5s', 'Q4s', 'Q3s', 'Q2s']].map(t => t.map(s => PT.parseClass(s)));
/* Preflop tuning constants, fitted in Node against the calibration targets (see the notes at each use). */
const PF = {
  // opener facing a 3-bet: continue width (share of the opening range) and 4-bet width
  cwIP: 0.58, cwOOP: 0.44, ratio0: 3.5, ratioExp: 0.8, cwLo: 0.45, cwHi: 1.3, cwCap: 0.85,
  // b4T: the 4-bet bluffs (BLUFF4 tiers) are sized to this share of all 4-bets, against the value 4-bet width v4
  v4a: 0.010, v4b: 0.06, v4c: 0.05, b4T: 0.3,
  // shallow (<45bb) 3-bet defence blends in over 20-45bb: a little tighter, more 4-bet jams (no cliff at 40bb)
  shTop: 45, shSpan: 25, shCw: 0.12, shV4: 0.65,
  // a cold-caller facing a squeeze defends a share of its flatting range set by the price, like a limper does
  sqIP: 1.0, sqOOP: 0.85, sqLo: 0.2, sqHi: 0.7, sq4: 0.08,
  // facing a 4-bet: continue width blends from the shallow to the deep read over 40-80bb; smaller 4-bets get more calls.
  // A player who has not acted yet (cold) continues with premiums only.
  // (shallow: about half the 3-bet range continues, near the minimum defence frequency against a 2.2x 4-bet)
  d4Lo: 40, d4Hi: 80, c4Shal: 0.58, r4Ref: 2.3, r4Exp: 0.8, cold4J: 0.012, cold4C: 0.022,
  // an open bigger than a quarter of the stack is answered on equity against the opener's range (fully from 40%)
  bigLo: 0.25, bigHi: 0.4,
  // a raise that commits: answered on equity once calling would leave an SPR under cmHi (fully under cmLo); hands
  // cmJam of equity above the price shove rather than call
  cmHi: 0.75, cmLo: 0.25, cmJam: 0.08,
  // hero EV, preflop: implied odds of a hand ahead of the callers (see combine in evaluate.js)
  impW: 0.25, impSpr: 2, impFull: 0.75,
  // bubble factor on non-all-in preflop widths: full up to 22bb deep, fading smoothly beyond
  bfEff: 22, bfFade: 40,
  // big blind's extra continue width against a small-blind open (it has position)
  bbIP: 0.15, bbIP3: 0.3,
  // a limper facing an iso-raise defends a share of its own range set by the price (MDF)
  limpIP: 1.4, limpOOP: 1.15, limpLo: 0.25, limpHi: 0.88, limp3: 0.05,
  // deep open-jams: perceived value width decays with depth; the bluff share is a fraction of the jam range
  jamExp: 1.6, jamFloor: 0.006, airShare: 0.42, airExp: 0.4,
  // a deep jam over a raise is read as more value-heavy than an open-jam: airShareF over a 3-bet or more (a 4-bet or
  // 5-bet shove). A 3-bet shove over one raise scales it by (opener width / air3Ref)^air3Exp, at most air3Max: a wide
  // opener has to keep calling with more of its weaker hands, so the jammer can carry more air (about 0.16 against a
  // 9-max UTG open, 0.21 UTG 6-max, 0.39 BTN, 0.5 heads-up).
  airShareF: 0.25, air3Ref: 0.22, air3Exp: 2 / 3, air3Max: 0.5,
  // a hero jam over a raise carries no more air than it takes for the callers to stop a pure bluff with airEq equity
  airEq: 0.33,
  // the most air a deep open- or iso-jam (no raise yet) may carry, as a share of its range, for the same rule
  airOpenMax: 0.5,
  // preflop, the hero's answer to a re-raise may be a jam (not only fold or call)
  reJam: 1,
  // heads-up against a bet, the share of the minimum defence frequency a player keeps at least, by street
  // (scaled down by the bubble factor: under ICM pressure folding more is correct)
  defFloor: [0, 0, 1, 1], defFloorR: [0, 0, 1, 1],
  // postflop range reads keep this share of an action's own frequency as noise on every hand (at most 0.03)
  trackNoise: 0.1
};

const ONES169 = new Float32Array(169).fill(1);
const smooth01 = x => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };
/* Range-relative defence: thresholds (in PCT) for the top `cont` and `top` shares of the range w (169 weights). */
function rangeCut(w, cont, top) {
  let tot = 0; for (let c = 0; c < 169; c++) tot += w[c] * SIZE[c];
  let thr = 1, thrT = 0;
  if (tot > 0) {
    let cum = 0; const tT = top * tot;
    for (const c of RANK) { const x = w[c] * SIZE[c]; if (!x) continue; cum += x; if (!thrT && cum >= tT) thrT = PCT[c]; if (cum >= cont * tot) { thr = PCT[c]; break; } }
  }
  return { thr, thrT };
}
/* Preflop policy for one player's view. Returns probs per class [fold, call/check, raise] and raise size.
   Facing an all-in: call on equity against the shover's range. Facing a raise that commits the stack (calling leaves
   an SPR below PF.cmHi), the answer blends into the same equity read (fully at PF.cmLo), with the rest of the stack
   assumed to go in and the strongest continues shoving, so the switch between the two is gradual in depth. */
function prePolicy(v, T) {
  init();
  const callCost = Math.min(v.toCall, v.stack), rest = v.stack - callCost;
  if (v.toCall > 0 && (v.facingAllIn || v.toCall >= v.stack)) return equityPolicy(v, T, 0, false);
  const sprC = v.toCall > 0 && rest > 0 ? rest / Math.max(1, v.pot + callCost) : Infinity;
  const cw = clamp((PF.cmHi - sprC) / (PF.cmHi - PF.cmLo), 0, 1);
  if (cw >= 1) return equityPolicy(v, T, rest, true);
  const N = basePolicy(v, T);
  if (cw <= 0) return N;
  const E = equityPolicy(v, T, rest, true), p = new Float32Array(507);
  for (let k = 0; k < 507; k++) p[k] = (1 - cw) * N.p[k] + cw * E.p[k];
  return { p, raiseTo: cw >= 0.5 ? v.committed + v.stack : N.raiseTo };
}
/* Equity answer to a shove (rest = 0) or to a committing raise (rest = the stack left after calling, assumed to go in).
   When a raise is possible, hands well ahead of the price shove instead of calling. */
function equityPolicy(v, T, rest, canJam) {
  const p = new Float32Array(507), callCost = Math.min(v.toCall, v.stack), bf = v.bf || 1;
  const put = callCost + rest, need = bf * put / (v.pot + rest + bf * put), eqv = eqVsRangeAll(v.aggW || ONES169);
  for (let c = 0; c < 169; c++) {
    const k = sig((eqv[c] - need - T.jamAdj) / 0.018), r = canJam ? Math.min(k, sig((eqv[c] - need - PF.cmJam - T.jamAdj) / 0.018)) : 0;
    p[c * 3] = 1 - k; p[c * 3 + 1] = k - r; p[c * 3 + 2] = r;
  }
  return { p, raiseTo: canJam ? v.committed + v.stack : 0 };
}
function basePolicy(v, T) {
  const p = new Float32Array(507), allTo = v.committed + v.stack;
  let raiseTo = 0;
  const set = (c, f, k, r) => { p[c * 3] = f; p[c * 3 + 1] = k; p[c * 3 + 2] = r; };
  const fin = to => { to = Math.max(Math.round(to / 10) * 10, v.minTo); if (to - v.committed >= 0.42 * v.stack || to > allTo) to = allTo; return to; };
  const callCost = Math.min(v.toCall, v.stack);
  /* ICM: the bubble factor tightens the non-all-in widths (each by 1/sqrt(bfx)) in full up to PF.bfEff deep and fades
     smoothly beyond (deeper stacks risk a smaller share of the stack on a raise or a call). All-in decisions use v.bf. */
  const bf = v.bf || 1, bfx = Math.sqrt(bf > 1 ? 1 + (bf - 1) / (1 + Math.max(0, v.eff - PF.bfEff) / PF.bfFade) : 1);
  if (v.nRaises === 0) {
    if (v.toCall === 0) { // limped pot, BB option
      const w = (v.eff <= 13 ? 0.14 : 0.2) * Math.sqrt(T.threeB) * (v.nLimpers > 1 ? 0.75 : 1) / bfx;
      raiseTo = v.eff <= 13 ? allTo : fin(v.curBet + (3 + v.nLimpers) * BB);
      for (let c = 0; c < 169; c++) { const r = soft(PCT[c], w); set(c, 0, 1 - r, r); }
      return { p, raiseTo };
    }
    if (v.eff <= 13) {
      const w = pushWidth(v.eff, v.nb, v.ante) * T.jam * (v.nLimpers > 0 ? 0.45 : 1) / Math.sqrt(bf);
      for (let c = 0; c < 169; c++) {
        const r = soft(PCT[c], w);
        const k = v.isSB && v.nLimpers === 0 && T.limp > 0 ? Math.max(0, soft(PCT[c], w + 0.25) - r) : 0;
        set(c, 1 - r - k, k, r);
      }
      return { p, raiseTo: allTo };
    }
    let w = rfiWidth(v.nb, v.n, v.ante) * T.open / bfx;
    if (v.nLimpers > 0) w *= 0.5;
    const limpW = T.limp > 0 ? w + T.limp * 0.3 : (v.nLimpers > 0 ? w + (v.isSB ? 0.22 : 0.06) : 0);
    let open = v.n === 2 ? (v.format === 'mtt' ? 2 : 2.5) : v.isSB ? 3 : (v.format === 'mtt' ? (v.eff < 25 ? 2 : 2.2) : 2.5);
    raiseTo = fin((open + 1.5 * v.nLimpers + (v.nLimpers && !v.ip ? 0.5 : 0)) * BB);
    for (let c = 0; c < 169; c++) {
      const r = soft(PCT[c], Math.min(w, 0.98)), k = limpW ? Math.max(0, soft(PCT[c], limpW) - r) : 0;
      set(c, 1 - r - k, k, r);
    }
    return { p, raiseTo };
  }
  if (v.nRaises === 1) {
    const wa = clamp(v.aggWidth || 0.2, 0.03, 1);
    if (v.limped && v.myW) {
      /* A limper facing an iso-raise has already capped its range: it defends a share of that range set by the
         price (minimum defence frequency), not an absolute top-x% as if it had not entered the pot. At 22bb or less
         its raises are shoves. */
      const mdf = (v.pot - v.toCall) / Math.max(v.pot, 1);
      const cf = clamp(mdf * (v.ip ? PF.limpIP : PF.limpOOP) * T.call / bfx, PF.limpLo, PF.limpHi);
      const { thr, thrT } = rangeCut(v.myW, cf, PF.limp3 * Math.sqrt(T.threeB));
      raiseTo = v.eff <= 22 ? allTo : fin(v.curBet * (v.ip ? 3 : 3.5));
      for (let c = 0; c < 169; c++) { const r = soft(PCT[c], thrT), k = Math.max(0, soft(PCT[c], thr) - r); set(c, Math.max(0, 1 - r - k), k, r); }
      return { p, raiseTo };
    }
    if (v.eff <= 22) { // reshove zone: shove the top of a range sized to the raiser's width; BB also calls some
      const f = clamp((22 - v.eff) / 12, 0, 1);
      const isBtn = v.n > 2 ? v.i === v.n - 3 : false;
      const wj = clamp(0.03 + (0.25 + 0.3 * f) * wa, 0.03, 0.45) * Math.sqrt(T.threeB) / Math.sqrt(bf);
      const sfc = clamp(Math.pow(2.2 / (v.curBet / BB), 1.2), 0.3, 1.2);
      const wc = (v.isBB ? Math.max(0, clamp((0.32 + 0.8 * wa) * sfc, 0, 0.75) * T.call - wj)
        : (isBtn ? 0.06 + 0.15 * wa : v.isSB ? 0.02 : 0.02 + 0.08 * wa) * (1 - f) * T.call) / bfx;
      for (let c = 0; c < 169; c++) { const r = soft(PCT[c], wj); const k = wc > 0 ? Math.max(0, soft(PCT[c], wj + wc) - r) : 0; set(c, Math.max(0, 1 - r - k), k, r); }
      return { p, raiseTo: allTo };
    }
    // total continue (cw) and 3-bet (t3) frequencies fitted to solver-like defense vs a balanced opener
    const isBtn = v.n > 2 ? v.i === v.n - 3 : false;
    let t3, cw;
    if (v.isBB) { // with position on a small-blind opener the big blind defends wider
      const bip = v.ip && v.n > 2 ? PF.bbIP : 0;
      t3 = 0.06 + 0.18 * wa + PF.bbIP3 * bip; cw = Math.min(v.n === 2 ? 0.72 : 0.6 + bip, 0.23 + 0.75 * wa + bip);
    }
    else if (v.isSB) { t3 = 0.035 + 0.22 * wa; cw = 0.04 + 0.25 * wa; }
    else if (isBtn) { t3 = 0.035 + 0.2 * wa; cw = 0.07 + 0.45 * wa; }
    else { t3 = 0.03 + 0.17 * wa; cw = 0.025 + 0.3 * wa; }
    // bigger opens get narrower defence (no floor: very large opens are answered on equity below)
    const sf = Math.min(Math.pow(2.5 / (v.curBet / BB), 0.8), 1.25);
    cw *= sf; t3 *= Math.sqrt(sf);
    if (v.nCallers > 0) { t3 *= 1.15; if (!v.isBB) cw *= 0.75; }
    t3 *= T.threeB / bfx;
    cw = Math.min(t3 + Math.max(0, cw - t3) * T.call / bfx, 0.9);
    let v3 = 0.65 * t3;
    const b = clamp(0.35 * t3 / 0.039, 0, 0.9);
    raiseTo = fin(v.curBet * (v.ip ? 3 : 4) + v.nCallers * v.curBet);
    /* An open of more than PF.bigLo of the stack blends (fully at PF.bigHi) into an answer on equity against the
       opener's range: call or shove with what has the price, no blocker 3-bet bluffs into a pot-committed opener. */
    const big = clamp((v.curBet / BB / Math.max(v.eff, 1) - PF.bigLo) / (PF.bigHi - PF.bigLo), 0, 1);
    let eqv = null, need = 0, needJ = 0;
    if (big > 0) {
      eqv = eqVsRangeAll(v.aggW || ONES169);
      need = bf * callCost / (v.pot + bf * callCost);
      const jamAdd = allTo - v.curBet; needJ = bf * (callCost + jamAdd) / (v.pot + jamAdd + bf * (callCost + jamAdd));
      raiseTo = allTo;
    }
    for (let c = 0; c < 169; c++) {
      let r = soft(PCT[c], v3);
      if (BLUFF3.has(c)) r += b * (1 - r);
      let k = Math.max(0, soft(PCT[c], cw) - r);
      if (big > 0) {
        const ke = sig((eqv[c] - need - T.jamAdj) / 0.018), re = Math.min(ke, sig((eqv[c] - needJ - 0.06 - T.jamAdj) / 0.018));
        r = (1 - big) * r + big * re; k = (1 - big) * k + big * Math.max(0, ke - re);
      }
      set(c, Math.max(0, 1 - r - k), k, r);
    }
    return { p, raiseTo };
  }
  if (v.nRaises === 2) {
    if (v.openerIsMe) {
      /* Opener facing a 3-bet. Continue width is a share of its own opening range, wider in position and against
         smaller 3-bets (anchored at 3.5x); the value 4-bet width grows with the opening range, and the blocker
         bluffs (A5s-A2s) scale with it, as BLUFF3 does for 3-bets. Shallower than PF.shTop it blends (over PF.shSpan)
         into a slightly tighter defence with more 4-bet shoves, rather than switching at one depth. */
      const own = clamp(v.myWidth || 0.2, 0.03, 1);
      let v4 = (PF.v4a + PF.v4b * own + PF.v4c * clamp(v.aggWidth || 0.08, 0, 0.3)) * T.fourB / bfx;
      const ratio = v.curBet / Math.max(v.myBet || v.curBet / 3, 1);
      let cw = own * (v.ip ? PF.cwIP : PF.cwOOP) * Math.sqrt(T.call) * clamp(Math.pow(PF.ratio0 / ratio, PF.ratioExp), PF.cwLo, PF.cwHi);
      cw = Math.min(cw, own * PF.cwCap) / bfx;
      const sh = clamp((PF.shTop - v.eff) / PF.shSpan, 0, 1);
      cw *= 1 - PF.shCw * sh; cw = Math.max(cw, v4 * 1.15); v4 *= 1 + PF.shV4 * sh;
      // bluff weight per class (4 suited combos each), so bluffs make b4T of the 4-bets; each class at most 0.9
      const bw = new Float32Array(169);
      let left = PF.b4T / (1 - PF.b4T) * v4 * 1326 / 4;
      for (const tier of BLUFF4) { if (left <= 1e-9) break; const x = Math.min(0.9, left / tier.length); for (const c of tier) bw[c] = x; left -= x * tier.length; }
      raiseTo = fin(v.curBet * (v.ip ? 2.3 : 2.6));
      for (let c = 0; c < 169; c++) {
        let r = soft(PCT[c], v4);
        if (bw[c]) r += bw[c] * (1 - r);
        const k = Math.max(0, soft(PCT[c], cw) - r);
        set(c, Math.max(0, 1 - r - k), k, Math.min(1, r));
      }
    } else if (v.calledOpen && v.myW) {
      /* A cold-caller facing a squeeze has capped its range by flatting: it defends a share of that range set by
         the price (as a limper does), with the top of it as a small 4-bet. */
      const mdf = (v.pot - v.toCall) / Math.max(v.pot, 1);
      const cf = clamp(mdf * (v.ip ? PF.sqIP : PF.sqOOP) * T.call / bfx, PF.sqLo, PF.sqHi);
      const { thr, thrT } = rangeCut(v.myW, cf, PF.sq4 * Math.sqrt(T.fourB));
      raiseTo = fin(v.curBet * 2.4);
      for (let c = 0; c < 169; c++) { const r = soft(PCT[c], thrT), k = Math.max(0, soft(PCT[c], thr) - r); set(c, Math.max(0, 1 - r - k), k, r); }
    } else {
      const v4 = 0.025 * T.fourB / bfx, cw = 0.02 * T.call / bfx;
      raiseTo = fin(v.curBet * 2.4);
      for (let c = 0; c < 169; c++) { const r = soft(PCT[c], v4), k = Math.max(0, soft(PCT[c], cw + v4) - r); set(c, 1 - r - k, k, r); }
    }
    return { p, raiseTo };
  }
  /* Facing a 4-bet or more. A player who has not acted yet continues with premiums only. The 3-bettor's continue width
     blends from the shallow read (mostly shove or fold) to the deep one over PF.d4Lo-PF.d4Hi, and a smaller 4-bet
     (raise-to over its own 3-bet) gets more calls. */
  const own = clamp(v.myWidth || 0.1, 0.02, 0.5);
  let jw = 0.015 * Math.sqrt(T.fourB), cw = jw;
  if (!v.acted) { jw = PF.cold4J * Math.sqrt(T.fourB); cw = PF.cold4C * Math.sqrt(T.call); }
  else if (v.nRaises === 3) {
    jw = clamp(0.3 * own, 0.018, 0.07) * Math.sqrt(T.fourB);
    const ratio = v.curBet / Math.max(v.myBet, 1), rs = clamp(Math.pow(PF.r4Ref / ratio, PF.r4Exp), 0.6, 1.3);
    const s = smooth01((v.eff - PF.d4Lo) / (PF.d4Hi - PF.d4Lo)), cwDeep = clamp(0.55 * own, jw, 0.14) * Math.sqrt(T.call), cwShal = clamp(PF.c4Shal * own, jw, 0.14) * Math.sqrt(T.call);
    cw = Math.max(jw, (cwShal + (cwDeep - cwShal) * s) * rs);
  }
  jw /= bfx; cw /= bfx;
  for (let c = 0; c < 169; c++) { const r = soft(PCT[c], jw), k = Math.max(0, soft(PCT[c], Math.max(cw, jw)) - r); set(c, 1 - r - k, k, r); }
  return { p, raiseTo: allTo };
}

/* ---------- Board tables ---------- */
const BCACHE = new Map();
function boardKey(board) { return board.join('.'); }
/* Draw potential of a combo: chance its draws arrive. `out` (optional) receives the same figure without the flush
   draw (noFd), without the two-overcards term (noOc), without both (noFdOc), and whether it has a flush draw (fd), so
   a dominated flush draw can be discounted and catchUp() can count overcard outs itself. */
function drawPot(a, b, board, st, out) {
  if (out) { out.noFd = 0; out.noOc = 0; out.noFdOc = 0; out.fd = 0; }
  if (st >= 3) return 0;
  const cs = [a, b, ...board];
  const sc = [0, 0, 0, 0], hc = [0, 0, 0, 0];
  let mAll = 0, mB = 0, maxB = 0;
  for (const c of cs) { sc[c & 3]++; mAll |= 1 << (c >> 2); }
  hc[a & 3]++; hc[b & 3]++;
  for (const c of board) { mB |= 1 << (c >> 2); maxB = Math.max(maxB, c >> 2); }
  let fd = 0, bd = 0;
  for (let s = 0; s < 4; s++) {
    if (sc[s] >= 5) return 0;
    if (sc[s] === 4 && hc[s] >= 1) fd = 1;
    else if (st === 1 && sc[s] === 3 && hc[s] >= 1) bd = hc[s] === 2 ? 1 : 0.5;
  }
  const STR = PT.STR; // STR already treats A-2-3-4-5 as a straight
  if (STR[mAll] >= 0) return 0;
  let outs = 0;
  for (let r = 0; r < 13; r++) {
    if ((mAll >> r) & 1) continue;
    if (STR[mAll | (1 << r)] >= 0 && STR[mB | (1 << r)] < 0) outs++;
  }
  const oc = st === 1 && (a >> 2) > maxB && (b >> 2) > maxB && (a >> 2) !== (b >> 2) ? 1 : 0;
  const f = st === 1 ? [0.35, 0.315, 0.165, 0.045, 0.12] : [0.196, 0.17, 0.087, 0, 0.065];
  const sd = outs >= 2 ? f[1] : outs === 1 ? f[2] : 0;
  const restNoOc = (1 - sd) * (1 - bd * f[3]), rest = restNoOc * (1 - oc * f[4]);
  if (out) { out.noFd = 1 - rest; out.noOc = 1 - (1 - fd * f[0]) * restNoOc; out.noFdOc = 1 - restNoOc; out.fd = fd; }
  return 1 - (1 - fd * f[0]) * rest;
}
const DP = { noFd: 0, noOc: 0, noFdOc: 0, fd: 0 };
function boardInfo(board) {
  const key = boardKey(board);
  let bi = BCACHE.get(key);
  if (bi) return bi;
  const st = board.length === 3 ? 1 : board.length === 4 ? 2 : 3;
  const hs = new Float32Array(PT.NC).fill(-1), ehs = new Float32Array(PT.NC).fill(-1), pot = new Float32Array(PT.NC), score = new Int32Array(PT.NC);
  const potNoFd = new Float32Array(PT.NC), potNoOc = new Float32Array(PT.NC), potNoFdOc = new Float32Array(PT.NC), fdS = new Int8Array(PT.NC).fill(-1), fdH = new Int8Array(PT.NC);
  const dead = new Uint8Array(52); for (const c of board) dead[c] = 1;
  const bs = [0, 0, 0, 0]; for (const c of board) bs[c & 3]++;
  const live = [];
  for (let k = 0; k < PT.NC; k++) { const a = PT.CA[k], b = PT.CB[k]; if (dead[a] || dead[b]) continue; score[k] = PT.eval2b(a, b, board); live.push(k); }
  live.sort((x, y) => score[x] - score[y]);
  const n = live.length;
  for (let i = 0; i < n;) { let j = i; while (j < n && score[live[j]] === score[live[i]]) j++; const v = (i + (j - i) / 2) / n; for (let t = i; t < j; t++) hs[live[t]] = v; i = j; }
  for (const k of live) {
    const a = PT.CA[k], b = PT.CB[k];
    pot[k] = drawPot(a, b, board, st, DP); ehs[k] = hs[k] + (1 - hs[k]) * pot[k] * 0.85;
    potNoFd[k] = DP.noFd; potNoOc[k] = DP.noOc; potNoFdOc[k] = DP.noFdOc;
    if (DP.fd) for (let s = 0; s < 4; s++) { const hc = ((a & 3) === s) + ((b & 3) === s); if (hc && bs[s] + hc === 4) { fdS[k] = s; fdH[k] = Math.max((a & 3) === s ? a >> 2 : -1, (b & 3) === s ? b >> 2 : -1); } }
  }
  const order = live.slice().sort((x, y) => ehs[y] - ehs[x]);
  // texture
  const suits = [0, 0, 0, 0]; let rmask = 0; for (const c of board) { suits[c & 3]++; rmask |= 1 << (c >> 2); }
  let conn = 0; for (let h = 12; h >= 3; h--) { const win = (31 << Math.max(0, h - 4)) & 0x1fff; let c = 0, m = rmask & win; while (m) { m &= m - 1; c++; } conn = Math.max(conn, c); }
  const paired = board.length - PT.POPC[rmask];
  const wet = Math.max(...suits) >= 2 && board.length === 3 ? (conn >= 2 ? 2 : 1) : conn >= 3 ? 1 : 0;
  bi = { st, board: board.slice(), hs, ehs, pot, potNoFd, potNoOc, potNoFdOc, fdS, fdH, score, live, order, wet: wet >= 1, flushy: Math.max(...suits), conn, paired };
  if (BCACHE.size > 60) BCACHE.clear();
  BCACHE.set(key, bi);
  return bi;
}

/* Equity of each combo in `w` against the range `oppW`. The hand that is ahead now wins unless the other hand
   catches up, through its draws (pot) or, for made hands, through improving: an underpair to a set (2 outs), a
   kicker battle (3), a lower pair (5), two pair to a full house (4), a set or trips to a full house (7 on the flop,
   10 on the turn), and a high card pairing up (5 net; two overcards to a pair, 6). Pairing up doesn't beat a straight
   or better. A flush draw loses its flush outs against a higher flush draw, or against a made flush whose best hole
   card in the suit is higher (a board ace doesn't matter: both flushes share it). Samples at most 220 opponent combos. This drives the opponents' calls only; the hero's
   own equities are enumerated exactly in evaluate.js. */
const OPPK = new Int32Array(PT.NC), OPPW = new Float32Array(PT.NC);
// the chance that o outs come: both hands are known here (combo against combo), so 45 cards are unseen on the flop
// (then 44 for the river) and 44 on the turn
const OUT_EQ = [[], [], []];
for (let o = 0; o <= 12; o++) { OUT_EQ[1][o] = 1 - (1 - o / 45) * (1 - o / 44); OUT_EQ[2][o] = o / 44; OUT_EQ[0][o] = 0; }
/* per-board arrays for catchUp, built on first use */
function catchPrep(bi) {
  if (bi.cu) return bi.cu;
  const N = PT.NC, dr = new Float32Array(N), drN = new Float32Array(N), ck = new Int8Array(N), pr = new Int8Array(N).fill(-1), pp = new Uint8Array(N), r1 = new Int8Array(N), r2 = new Int8Array(N);
  const flS = new Int8Array(N).fill(-1), flH = new Int8Array(N).fill(-1), bs = [0, 0, 0, 0];
  for (const c of bi.board) bs[c & 3]++;
  for (const k of bi.live) {
    const s = bi.score[k], ca = PT.CA[k], cb = PT.CB[k], a = ca >> 2, b = cb >> 2;
    ck[k] = s >> 20; if (ck[k] === 1) pr[k] = (s >> 12) & 15;
    // a high-card hand counts its overcard outs in catchUp, so its draw figure leaves the overcard term out
    dr[k] = (ck[k] === 0 ? bi.potNoOc[k] : bi.pot[k]) * 0.9; drN[k] = (ck[k] === 0 ? bi.potNoFdOc[k] : bi.potNoFd[k]) * 0.9;
    if (ck[k] === 5) for (let t = 0; t < 4; t++) { const hc = ((ca & 3) === t) + ((cb & 3) === t); if (hc && bs[t] + hc >= 5) { flS[k] = t; flH[k] = Math.max((ca & 3) === t ? a : -1, (cb & 3) === t ? b : -1); } }
    r1[k] = a; r2[k] = b; pp[k] = a === b ? 1 : 0;
  }
  return (bi.cu = { dr, drN, ck, pr, pp, r1, r2, flS, flH, oe: OUT_EQ[bi.st], fdS: bi.fdS, fdH: bi.fdH, st: bi.st, paired: bi.paired });
}
function catchUp(cu, k, j) { // equity of combo k when its hand is behind j's now
  const c = cu.ck[k], cj = cu.ck[j], fs = cu.fdS[k];
  const deadFd = fs >= 0 && ((fs === cu.fdS[j] && cu.fdH[k] < cu.fdH[j]) || (cj === 5 && cu.flS[j] === fs && cu.fdH[k] < cu.flH[j]));
  const draw = deadFd ? cu.drN[k] : cu.dr[k];
  let o = 0;
  if (c <= 1 && cj >= 4) o = 0;
  else if (c === 0) o = cj === 0 ? 5 : cj === 1 ? 3 * ((cu.r1[k] > cu.pr[j]) + (cu.r2[k] > cu.pr[j])) : 0;
  else if (c === 1) o = cu.pp[k] ? 2 : cj === 1 ? (cu.pr[k] === cu.pr[j] ? 3 : 5) : 2;
  else if (c === 2) o = cu.paired > 0 ? 2 : 4; // lower two pair on a paired board: only its own pair's two cards fill up
  else if (c === 3) o = cj === 3 ? (cu.pp[k] ? 1 : 3) : cu.st === 1 ? 7 : 10; // set under set: quads only; trips vs better kicker: the kicker's 3
  return o ? 1 - (1 - draw) * (1 - cu.oe[o]) : draw;
}
/* Equity of each combo in w (all live combos when w is null) against the range oppW. The result depends only on the
   board, on which combos w holds, and on oppW, so it is kept per board (by a hash of both) for the many policy reads
   one decision makes; callers only read it. */
const EQPC = new WeakMap();
function eqVsRangePost(bi, w, oppW) {
  if (bi.st >= 3) return eqVsRangeRiver(bi, w, oppW); // quicker than the hash
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (const k of bi.live) { h1 = Math.imul(h1 ^ Math.round(oppW[k] * 1e7), 16777619); if (w) h2 = Math.imul(h2 ^ (w[k] > 0 ? k + 1 : 0), 16777619); }
  const key = h1 + ':' + (w ? h2 : 'all');
  let m = EQPC.get(bi); if (!m) EQPC.set(bi, m = new Map());
  if (m.has(key)) return m.get(key);
  const r = eqVsRangePostRaw(bi, w, oppW);
  if (m.size >= 64) m.clear();
  m.set(key, r);
  return r;
}
/* The same on the river, where the better hand simply wins: one pass up the hands in score order (bi.live), keeping
   the sampled weight below and level with the current score, in all and per card. The hands that share a card with
   combo k come off by those per-card sums (k itself, in both of its cards' sums, goes back on once). */
function eqVsRangeRiver(bi, w, oppW) {
  const sc = bi.score, live = bi.live, out = new Float32Array(PT.NC), L = live.length;
  let n = 0, mx = 0;
  for (let i = 0; i < L; i++) if (oppW[live[i]] > mx) mx = oppW[live[i]];
  if (mx <= 0) return null;
  const thr = mx * 0.01;
  for (let i = 0; i < L; i++) if (oppW[live[i]] > thr) n++;
  // combo k meets the samples m, m + step, ... with m = k % step: group g holds the samples of one remainder
  const step = Math.max(1, Math.ceil(n / 220)), S = 53; // per group: 52 cards, then the whole
  const all = new Float64Array(step * S), num = new Int32Array(step * S), lt = new Float64Array(step * S), eq = new Float64Array(step * S), grp = new Int16Array(L).fill(-1);
  const add = (A, g, k, x) => { const o = g * S; A[o + PT.CA[k]] += x; A[o + PT.CB[k]] += x; A[o + 52] += x; };
  for (let i = 0, m = 0; i < L; i++) { const k = live[i]; if (oppW[k] > thr) { const g = grp[i] = m++ % step; add(all, g, k, oppW[k]); add(num, g, k, 1); } }
  for (let i = 0; i < L;) {
    const h = sc[live[i]]; let j = i;
    for (; j < L && sc[live[j]] === h; j++) if (grp[j] >= 0) add(eq, grp[j], live[j], oppW[live[j]]);
    for (let q = i; q < j; q++) {
      const k = live[q];
      if (w && !(w[k] > 0)) continue;
      const g = k % step, o = g * S, a = o + PT.CA[k], b = o + PT.CB[k], own = grp[q] === g;
      if (num[o + 52] - num[a] - num[b] + (own ? 1 : 0) <= 0) { out[k] = 0.5; continue; }
      const x = own ? oppW[k] : 0, t = all[o + 52] - all[a] - all[b] + x;
      out[k] = (lt[o + 52] - lt[a] - lt[b] + 0.5 * (eq[o + 52] - eq[a] - eq[b] + x)) / t;
    }
    for (let q = i; q < j; q++) if (grp[q] >= 0) { add(lt, grp[q], live[q], oppW[live[q]]); const o = grp[q] * S; eq[o + PT.CA[live[q]]] = eq[o + PT.CB[live[q]]] = eq[o + 52] = 0; }
    i = j;
  }
  return out;
}
function eqVsRangePostRaw(bi, w, oppW) {
  const sc = bi.score, out = new Float32Array(PT.NC), cu = catchPrep(bi);
  let n = 0, mx = 0;
  for (const k of bi.live) if (oppW[k] > mx) mx = oppW[k];
  if (mx <= 0) return null;
  for (const k of bi.live) if (oppW[k] > mx * 0.01) { OPPK[n] = k; OPPW[n] = oppW[k]; n++; }
  let step = Math.max(1, Math.ceil(n / 220));
  for (const k of bi.live) {
    if (w && !(w[k] > 0)) continue;
    const a = PT.CA[k], b = PT.CB[k], h = sc[k];
    let s = 0, t = 0;
    for (let m = (k % step); m < n; m += step) {
      const j = OPPK[m], c = PT.CA[j], d = PT.CB[j];
      if (c === a || c === b || d === a || d === b) continue;
      const x = OPPW[m], hj = sc[j];
      s += x * (h > hj ? 1 - catchUp(cu, j, k) : h < hj ? catchUp(cu, k, j) : 0.5);
      t += x;
    }
    out[k] = t > 0 ? s / t : 0.5;
  }
  return out;
}
/* GTO-style share of bluffs in a betting range for a bet of f x pot, by street (draws can bluff more often early). The
   balanced share f/(1+2f) grows with the size (1/3 at pot, 0.43 at 3x), so it never falls for overbets; capped at 0.45. */
function bluffShare(f, st) { return Math.min(0.45, f / (1 + 2 * f) * [0, 1.2, 1.1, 1][st]); }

/* How much of a loose style's extra calling is left against a bet of f times the pot: all of it up to the pot, then less
   with every doubling (half of it at 2^over pots). Real loose players call too much, but a huge bet still scares off
   their weak hands. Hands that look strong keep paying, but what counts as strong rises with the bet too: ehs (the rank
   among all hands) from 0.70 to 0.92 at a pot-sized bet, from 0.90 to 0.99 at 16 pots, so top pair pays off a big
   overbet but not a 100bb shove into a 3bb pot. */
const overKeep = (over, f) => { const x = Math.log2(Math.max(1, f)) / over; return 1 / (1 + x * x); };
const overStrong = f => { const x = Math.min(1, Math.log2(Math.max(1, f)) / 4); return [0.7 + 0.2 * x, 0.92 + 0.07 * x]; };

/* Postflop policy: per combo [fold, check/call, bet/raise], plus size.
   w = this player's range (1326). oppW = the range of the player whose bet is faced. sz = a specific bet/raise-to
   size to read (for range tracking); the bet range tightens and polarises as the size grows. */
function postPolicy(v, T, bi, w, oppW, sz) {
  const p = new Float32Array(PT.NC * 3), st = v.street, ehs = bi.ehs, pot = bi.pot, hs = bi.hs;
  const allTo = v.committed + v.stack;
  let raiseTo = 0;
  if (v.toCall === 0) {
    let frac = st === 1 ? (v.initiative ? (bi.wet ? 0.66 : 0.33) : 0.66) : st === 2 ? 0.66 : 0.75;
    frac = Math.min(frac * T.size, 1.25);
    raiseTo = Math.max(BB, Math.round(frac * v.pot / 10) * 10);
    if (raiseTo >= 0.75 * v.stack) raiseTo = allTo;
    const to = sz || raiseTo, f = Math.max(0.05, (to - v.committed) / Math.max(v.pot, 1));
    const lf = clamp(Math.log2(f / frac), -1.5, 3.5);
    const vT = [0, 0.66, 0.7, 0.74][st] + (v.nOpp - 1) * 0.06 + (v.initiative ? 0 : 0.03) + 0.06 * lf;
    const mid = (v.initiative && st === 1 && v.nOpp === 1 ? 0.35 * Math.sqrt(T.bluff) * (bi.wet ? 0.6 : 1) : 0.05) * clamp(1 - lf, 0, 1.3);
    const pvA = new Float32Array(PT.NC), cand = new Float32Array(PT.NC);
    // turn and river, heads-up: what to bet for value is judged on equity against the opponent's tracked range
    const eqB = st >= 2 && oppW && v.nOpp === 1 ? eqVsRangePost(bi, w, oppW) : null;
    let V = 0, Bc = 0;
    for (const k of bi.live) {
      const e = eqB ? eqB[k] : ehs[k];
      let pv = sig((e - vT) / 0.045);
      if (e > 0.96 && st < 3) pv *= 0.8;
      if (v.checkToAgg) pv *= [0, 0.1, 0.3, 0.45][st];
      pvA[k] = pv;
      if (e < vT - 0.22) cand[k] = st === 3 ? (hs[k] < 0.3 ? 1.3 : 0.25) : (pot[k] > 0.12 ? 1.8 : 0.7);
      else if (e < vT - 0.08) cand[k] = 0.12;
      const x = w ? w[k] : 1;
      V += x * pv; Bc += x * (1 - pv) * cand[k];
    }
    const sh = bluffShare(f, st) * (v.nOpp > 1 ? 0.4 : 1) * (v.checkToAgg ? 0.5 : 1);
    const x0 = Bc > 0 ? Math.min(2, V * sh / (1 - sh) / Bc) * T.bluff : 0;
    for (const k of bi.live) {
      const pv = pvA[k], x = cand[k] ? Math.min(0.95, x0 * cand[k]) : mid;
      const r = Math.min(0.98, pv + (1 - pv) * Math.min(0.95, x));
      p[k * 3 + 1] = 1 - r; p[k * 3 + 2] = r;
    }
    return { p, raiseTo };
  }
  const facingRaise = v.nRaisesStreet >= 2;
  const canRaise = v.canRaise && v.stack > v.toCall;
  if (canRaise) {
    raiseTo = Math.round(3 * v.curBet / 10) * 10;
    raiseTo = Math.max(raiseTo, v.minTo);
    if (raiseTo - v.committed >= 0.45 * v.stack || raiseTo > allTo) raiseTo = allTo;
  }
  // continue when equity against the bettor's range beats the price (adjusted for position, players and style)
  const eqO = oppW ? eqVsRangePost(bi, w, oppW) : null, cont = new Float32Array(PT.NC);
  if (eqO) {
    const bf = v.bf || 1;
    let need = bf * v.toCall / (v.pot + bf * v.toCall);
    if (st < 3 && !v.ip) need /= 0.92;
    need *= 1 + 0.12 * (v.nOpp - 1);
    const needReg = need;
    need = need / Math.pow(T.cont, 0.9) + 0.3 * T.tAdj;
    // sig((eqO[k] - thr) / 0.035) = 1 / (1 + e^(thr / 0.035) e^(-eqO[k] / 0.035)): one exponential per hand for every threshold tried
    const live = bi.live, nL = live.length, xp = new Float64Array(nL), cut = new Float64Array(nL);
    for (let i = 0; i < nL; i++) { const k = live[i]; xp[i] = Math.exp(-eqO[k] / 0.035); cut[i] = ehs[k] < 0.08 ? 0.2 : 1; }
    // a loose style against more than a pot-sized bet: each hand's threshold moves back towards the balanced one
    const big = v.toCall / Math.max(v.pot - v.toCall, 1);
    if (T.over && big > 1 && need < needReg) {
      const lost = (1 - overKeep(T.over, big)) * (needReg - need) / 0.035, [lo, hi] = overStrong(big);
      for (let i = 0; i < nL; i++) { const g = clamp((ehs[live[i]] - lo) / (hi - lo), 0, 1); xp[i] *= Math.exp(lost * (1 - g * g * (3 - 2 * g))); }
    }
    const contAt = thr => { const c = Math.exp(thr / 0.035); for (let i = 0; i < nL; i++) cont[live[i]] = cut[i] / (1 + c * xp[i]); };
    contAt(need);
    /* Defend floor: heads-up against a bet or a raise, keep at least a share of the minimum defence frequency, taking
       the best bluff-catchers first. Equity against the aggressor's read range alone over-folds once that read is
       value-heavy, which would make any bluff print. Nits keep folding more (the floor scales with their continue factor). */
    const kF = v.nOpp === 1 && w ? ((facingRaise ? PF.defFloorR : PF.defFloor)[st] || 0) * Math.min(1, T.cont) * (bf > 1.05 ? 1.05 / bf : 1) : 0;
    if (kF > 0) {
      // the aggressor risks what it put in this street (our call plus what we already have in) to win the rest of the pot
      const mdf = clamp(1 - (v.toCall + v.committed) / Math.max(v.pot, 1), 0, 1), target = kF * mdf;
      let tot = 0, cm = 0; for (const k of bi.live) { if (!w[k]) continue; tot += w[k]; cm += w[k] * cont[k]; }
      if (tot > 0 && cm < target * tot) {
        let lo = need - 1, hi = need, n = 0;
        const ww = new Float64Array(nL), xw = new Float64Array(nL); // the hands in the range, packed
        for (let i = 0; i < nL; i++) { const x = w[live[i]]; if (x) { ww[n] = x * cut[i]; xw[n++] = xp[i]; } }
        for (let it = 0; it < 16; it++) {
          const mid = (lo + hi) / 2, c = Math.exp(mid / 0.035); let m = 0;
          for (let i = 0; i < n; i++) m += ww[i] / (1 + c * xw[i]);
          if (m >= target * tot) lo = mid; else hi = mid;
        }
        contAt(lo);
      }
    }
  } else {
    const mdf = clamp((v.pot - v.toCall) / Math.max(v.pot, 1), 0.2, 0.95);
    const cf = clamp(mdf * [0, 1, 0.95, 0.9][st] * T.cont * (facingRaise ? 0.55 : 1) * (v.nOpp > 1 ? 0.85 : 1), 0.04, 0.97);
    let tot = 0; for (const k of bi.live) tot += w[k];
    let thr = 0.5;
    if (tot > 0) { let cum = 0; const target = cf * tot; for (const k of bi.order) { cum += w[k]; if (cum >= target) { thr = ehs[k]; break; } } }
    thr = clamp(thr, (facingRaise ? 0.5 : 0.22) + T.tAdj, (facingRaise ? 0.9 : 0.82) + T.tAdj * 0.5);
    for (const k of bi.live) cont[k] = sig((ehs[k] - thr) / 0.035);
  }
  // raise multiple read as raise-to over the bet faced (a 3x raise reads 3, whatever the raiser already had in)
  const rTo = sz || raiseTo, rm = rTo > 0 ? rTo / Math.max(1, v.curBet) : 3;
  const eR = 0.9 + 0.03 * clamp(Math.log2(Math.max(0.5, rm) / 3), -1, 2);
  const rv = new Float32Array(PT.NC);
  let Vr = 0, Bc = 0;
  for (const k of bi.live) {
    const e = ehs[k], c = cont[k];
    let r = 0;
    if (canRaise) {
      if (facingRaise) r = e >= 0.95 ? 0.5 * T.raiseV : 0;
      else if (e >= eR) r = (st === 3 ? 0.55 : 0.45) * T.raiseV;
      else if (st < 3 && pot[k] >= 0.15 && hs[k] < 0.6) r = 0.2 * T.raiseD;
    }
    rv[k] = Math.min(r, 0.95);
    const x = w ? w[k] : 1;
    Vr += x * c * rv[k];
    if (st === 3 && !facingRaise) Bc += x * (1 - c) * (e < 0.25 ? 1 : 0.4);
  }
  // river bluff-raises in proportion to value raises
  let br = 0;
  if (canRaise && st === 3 && !facingRaise && Bc > 0) {
    const fr = Math.max(0.2, (rTo - v.committed - v.toCall) / (v.pot + v.toCall));
    const sh = bluffShare(fr, 3) * 0.7;
    br = Math.min(1.5, Vr * sh / (1 - sh) / Bc) * T.bluff;
  }
  for (const k of bi.live) {
    const c = cont[k], r = rv[k], b = st === 3 && !facingRaise ? Math.min(0.95, br * (ehs[k] < 0.25 ? 1 : 0.4)) : 0;
    const pr = c * r + (1 - c) * b, pc = c * (1 - r);
    p[k * 3] = Math.max(0, 1 - pr - pc); p[k * 3 + 1] = pc; p[k * 3 + 2] = pr;
  }
  return { p, raiseTo };
}

/* ---------- ICM ---------- */
function icm(stacks, prizes) {
  /* Malmuth-Harville finish-probability ICM over subsets of remaining players, memoised in one flat table
     (row per subset mask) so a 9-handed final table costs ~0.3ms instead of allocating a vector per subset. */
  const n = stacks.length, P = prizes, size = 1 << n, full = size - 1;
  const memo = new Float64Array(size * n), done = new Uint8Array(size);
  function rec(mask) {
    const placed = n - PT.POPC[mask & 0x1fff] - PT.POPC[(mask >> 13) & 0x1fff];
    if (mask === 0 || placed >= P.length) return -1;
    if (done[mask]) return mask * n;
    let tot = 0, cnt = 0;
    for (let i = 0; i < n; i++) if (mask >> i & 1) { tot += stacks[i]; cnt++; }
    const o = mask * n;
    for (let i = 0; i < n; i++) {
      if (!(mask >> i & 1)) continue;
      const pr = tot > 0 ? stacks[i] / tot : 1 / cnt;
      if (pr === 0) continue;
      memo[o + i] += pr * P[placed];
      const so = rec(mask & ~(1 << i));
      if (so >= 0) for (let j = 0; j < n; j++) memo[o + j] += pr * memo[so + j];
    }
    done[mask] = 1;
    return o;
  }
  const r = rec(full);
  return r >= 0 ? Array.from(memo.subarray(r, r + n)) : new Array(n).fill(0);
}
function bubbleFactor(stacks, prizes, h, v, amt, baseEq) {
  if (!prizes) return 1;
  const L = Math.min(stacks[h], stacks[v], amt > 0 ? amt : Infinity);
  if (L <= 0) return 1;
  const base = (baseEq || icm(stacks, prizes))[h];
  const w = stacks.slice(); w[h] += L; w[v] -= L;
  const l = stacks.slice(); l[h] -= L; l[v] += L;
  const gain = icm(w, prizes)[h] - base, loss = base - icm(l, prizes)[h];
  if (gain <= 1e-9) return 3;
  return clamp(loss / gain, 1, 3);
}

/* ---------- Realization ---------- */
const RC = { ip: 1.05, oop: 0.79, eqc: 0.35, agg: 0.04, limp: -0.22, off: -0.14, offLow: -0.05, offBw: 0.35 };
function rPre(cls, ip, eq, spr, nOpp, role) {
  const [hi, lo] = PT.classRanks(cls), gap = hi - lo, suited = PT.classIsSuited(cls), pair = hi === lo;
  let r = ip ? RC.ip : RC.oop;
  if (suited) r += 0.06;
  if (pair) r += 0.07 * Math.min(1, spr / 8);
  else {
    if (gap === 1) r += 0.03; else if (gap === 2) r += 0.015;
    if (hi >= 8 && lo >= 8) r += 0.02;
    /* Offsuit hands realize less the wider the rank gap: no penalty for connectors, a third of it at a gap of two, the
       full penalty from a gap of four up. A high second card (top pair with a good kicker) keeps less of it: the share
       eases from all of it with a seven or lower down to offBw with a jack or higher, so no rank is a cliff. */
    if (!suited && gap > 1) r += clamp((gap - 1) / 3, 0, 1) * (1 - (1 - RC.offBw) * clamp((lo - 5) / 4, 0, 1)) * (RC.off + (hi < 9 ? RC.offLow : 0));
  }
  r += RC.eqc * (eq - 0.5);
  if (role === 'agg') r += RC.agg; else if (role === 'limp') r += RC.limp;
  r = 1 - (1 - r) * Math.min(1, spr / 2.5);
  r *= Math.pow(0.93, Math.max(0, nOpp - 1));
  return clamp(r, 0.4, 1.25);
}
function rPost(street, ip, eq, spr, nOpp) {
  if (street >= 3) return 1;
  let r = (ip ? 1.0 : 0.9) + (street === 1 ? 0.2 : 0.12) * (eq - 0.5);
  r = 1 - (1 - r) * Math.min(1, spr / 4);
  r *= Math.pow(0.96, Math.max(0, nOpp - 1));
  return clamp(r, 0.6, 1.15);
}

Object.assign(PT, {
  BB, sig, clamp, initStrategy: init, eqClass, eqVsRangeAll, availCounts, eqComboVsRange, rangeWidth,
  TYPES, RC, PF, rfiWidth, pushWidth, prePolicy, boardInfo, postPolicy, eqVsRangePost, icm, bubbleFactor, rPre, rPost,
  pct: c => (init(), PCT[c]), softPct: (c, w) => (init(), soft(PCT[c], w)), rankList: () => (init(), RANK), classEqRandom: c => (init(), EQR[c])
});
})(typeof window !== 'undefined' ? window : globalThis);
