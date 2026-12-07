/* Heads-up push/fold: the small blind shoves or folds an unopened pot, the big blind calls or folds, at an effective
   stack of 15bb or less. Discounted CFR (α 1.5, β 0, γ 3, average restarted on powers of 4) over the 169 hand
   classes, with the all-in equity table (eqdata.js) and PAIR_CNT, the number of card-disjoint combo pairs for every
   pair of classes. Chip EV, or ICM over the whole table's stacks when there are prizes and more than two players
   (then each player maximises its own prize equity: a general-sum game, solved with the same alternating updates).
   Works in browsers, in the engine worker and in Node.

   PT.pushFoldSolve(game, opt) → solution
     game  { TS, TB }   total chips of the small and big blind at the decision (stack + chips already in)
           { cS, cB }   their blinds in the pot; D: dead money (antes)
           icm          optional { stacks(outcome) → full-table stacks, prizes, sb, bb } for ICM payoffs
     opt   { maxIter (3000), maxMs (25), target (0.005 bb), checkEvery (10) }
     solution { push, call: Float64Array(169) average strategies, evPush(c), evCall(c): big blinds relative to
                folding (evCall given that the small blind shoved), expl (bb per deal), iters, ms, stop }
   PT.pushFoldSpot(G, i)        the push/fold game when player i faces one of its two decisions, else null
   PT.pushFoldPolicy(G, i, asm, pre) a preflop policy ({ p, raiseTo }) for policyFor: the solved game at 15bb or less,
                                fading linearly into pre() (the regular preflop policy) by 25bb so play has no cliff
   PT.pushFoldRows(G, h, E)     replaces the fold and all-in (or call) rows of a preflop evaluation */
(function (G) {
'use strict';
const PT = G.PT || (G.PT = {});
const BB = 100, NCL = 169, MAX_BB = 15, BLEND_BB = 25, ALPHA = 1.5, GAMMA = 3;
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/* PAIR_CNT[i·169 + j]: card-disjoint (combo of class i, combo of class j) pairs; 1326 · 1225 in all */
let PAIR = null, EQT = null;
function pairCnt() {
  if (PAIR) return PAIR;
  const cnt = new Float64Array(NCL * NCL), a = PT.CA, b = PT.CB, cl = PT.CCL;
  for (let x = 0; x < 1326; x++) {
    const ax = a[x], bx = b[x], r = cl[x] * NCL;
    for (let y = 0; y < 1326; y++) { const ay = a[y], by = b[y]; if (ay === ax || ay === bx || by === ax || by === bx) continue; cnt[r + cl[y]]++; }
  }
  return (PAIR = cnt);
}
function eqTable() {
  if (EQT) return EQT;
  PT.initStrategy();
  const e = new Float64Array(NCL * NCL);
  for (let i = 0; i < NCL; i++) for (let j = 0; j < NCL; j++) e[i * NCL + j] = PT.eqClass(i, j);
  return (EQT = e);
}

/* Final stacks of the two blinds after each outcome: sf small blind folds, bf big blind folds to the shove,
   sw / bw the small / big blind wins the all-in */
function outcomes(g) {
  const X = Math.min(g.TS, g.TB);
  return {
    sf: [g.TS - g.cS, g.TB + g.D + g.cS], bf: [g.TS + g.D + g.cB, g.TB - g.cB],
    sw: [g.TS + X + g.D, g.TB - X], bw: [g.TS - X, g.TB + X + g.D]
  };
}

function solve(g, opt) {
  opt = opt || {};
  const t0 = now(), W = pairCnt(), EQ = eqTable(), O = outcomes(g);
  /* utilities: chips, or prize equity. The value of a big blind to each player: its marginal prize equity per chip
     where it folds (small blind: having folded; big blind: having folded to the shove), by central differences. */
  let US, UB, mS = 1, mB = 1;
  if (g.icm) {
    const I = g.icm, at = o => PT.icm(I.stacks(o), I.prizes), u = {};
    for (const k of ['sf', 'bf', 'sw', 'bw']) u[k] = at(O[k]);
    US = ['sf', 'bf', 'sw', 'bw'].map(k => u[k][I.sb]); UB = ['sf', 'bf', 'sw', 'bw'].map(k => u[k][I.bb]);
    const marg = (o, who, other) => {
      const d = Math.min(BB, o[who], o[other]); if (d <= 0) return 1e-12;
      const up = o.slice(), dn = o.slice(); up[who] += d; up[other] -= d; dn[who] -= d; dn[other] += d;
      const st = v => I.stacks(v), pz = I.prizes, ix = who === 0 ? I.sb : I.bb;
      return Math.max(1e-12, (PT.icm(st(up), pz)[ix] - PT.icm(st(dn), pz)[ix]) / (2 * d));
    };
    mS = marg(O.sf, 0, 1); mB = marg(O.bf, 1, 0);
  } else { US = ['sf', 'bf', 'sw', 'bw'].map(k => O[k][0]); UB = ['sf', 'bf', 'sw', 'bw'].map(k => O[k][1]); }
  const [Ssf, Sbf, Ssw, Sbw] = US, [, Bbf, Bsw, Bbw] = UB;
  /* v_push[i] = BS[i] + Σ_j AS[i, j] · call[j];  v_call[j] = Σ_i AB[j, i] · push[i]  (relative to folding, pair-weighted) */
  const AS = new Float64Array(NCL * NCL), AB = new Float64Array(NCL * NCL), BS = new Float64Array(NCL), rowW = new Float64Array(NCL);
  let tot = 0;
  for (let i = 0; i < NCL; i++) {
    let bs = 0, rw = 0;
    for (let j = 0; j < NCL; j++) {
      const w = W[i * NCL + j]; if (!w) continue;
      const e = EQ[i * NCL + j];
      AS[i * NCL + j] = w * (e * Ssw + (1 - e) * Sbw - Sbf);
      AB[j * NCL + i] = w * ((1 - e) * Bbw + e * Bsw - Bbf);
      bs += w * (Sbf - Ssf); rw += w;
    }
    BS[i] = bs; rowW[i] = rw; tot += rw;
  }
  const RSp = new Float64Array(NCL), RSf = new Float64Array(NCL), RBc = new Float64Array(NCL), RBf = new Float64Array(NCL);
  const SSp = new Float64Array(NCL), SSf = new Float64Array(NCL), SBc = new Float64Array(NCL), SBf = new Float64Array(NCL);
  const s = new Float64Array(NCL), c = new Float64Array(NCL), vP = new Float64Array(NCL), vC = new Float64Array(NCL);
  const push = new Float64Array(NCL), call = new Float64Array(NCL);
  const rm = (rp, rf, out) => { for (let i = 0; i < NCL; i++) { const a = rp[i] > 0 ? rp[i] : 0, b = rf[i] > 0 ? rf[i] : 0; out[i] = a + b > 0 ? a / (a + b) : 0.5; } };
  const avg = (sp, sf, out) => { for (let i = 0; i < NCL; i++) { const t = sp[i] + sf[i]; out[i] = t > 0 ? sp[i] / t : 0.5; } };
  const pushVals = (cc, out) => { for (let i = 0; i < NCL; i++) { let v = BS[i]; const r = i * NCL; for (let j = 0; j < NCL; j++) v += AS[r + j] * cc[j]; out[i] = v; } };
  const callVals = (ss, out) => { for (let j = 0; j < NCL; j++) { let v = 0; const r = j * NCL; for (let i = 0; i < NCL; i++) v += AB[r + i] * ss[i]; out[j] = v; } };
  // exploitability in (ICM-)big blinds per deal: each player's gain from best-responding to the other's average strategy
  function exploit() {
    avg(SSp, SSf, push); avg(SBc, SBf, call);
    pushVals(call, vP); callVals(push, vC);
    let gS = 0, gB = 0;
    for (let i = 0; i < NCL; i++) { gS += Math.max(0, vP[i]) - push[i] * vP[i]; gB += Math.max(0, vC[i]) - call[i] * vC[i]; }
    return (gS / mS + gB / mB) / 2 / tot / BB;
  }
  const maxIter = opt.maxIter || 3000, maxMs = opt.maxMs == null ? 25 : opt.maxMs, target = opt.target == null ? 0.005 : opt.target, every = opt.checkEvery || 10;
  let t = 0, expl = Infinity, stop = 'iterations';
  while (t < maxIter) {
    t++;
    let dp = 1, dn = 1, ds = 1, reset = false;
    if (t > 1) { const tp = t - 1, pa = Math.pow(tp, ALPHA); dp = pa / (pa + 1); dn = 0.5; ds = Math.pow(tp / t, GAMMA); reset = (t & (t - 1)) === 0 && (t & 0x55555555) !== 0; }
    if (reset) ds = 0;
    // small blind against the big blind's current strategy
    rm(RBc, RBf, c); rm(RSp, RSf, s); pushVals(c, vP);
    for (let i = 0; i < NCL; i++) {
      const v = vP[i], ev = s[i] * v;
      RSp[i] = (RSp[i] > 0 ? RSp[i] * dp : RSp[i] * dn) + v - ev;
      RSf[i] = (RSf[i] > 0 ? RSf[i] * dp : RSf[i] * dn) - ev;
      SSp[i] = SSp[i] * ds + s[i]; SSf[i] = SSf[i] * ds + 1 - s[i];
    }
    // big blind against the small blind's updated strategy
    rm(RSp, RSf, s); callVals(s, vC);
    for (let j = 0; j < NCL; j++) {
      const v = vC[j], ev = c[j] * v;
      RBc[j] = (RBc[j] > 0 ? RBc[j] * dp : RBc[j] * dn) + v - ev;
      RBf[j] = (RBf[j] > 0 ? RBf[j] * dp : RBf[j] * dn) - ev;
      SBc[j] = SBc[j] * ds + c[j]; SBf[j] = SBf[j] * ds + 1 - c[j];
    }
    if (t % every === 0) { expl = exploit(); if (expl <= target) { stop = 'target'; break; } }
    if (now() - t0 > maxMs) { stop = 'time'; break; }
  }
  expl = exploit(); // also leaves push / call and their values (vP against call, vC against push) current
  const colW = new Float64Array(NCL);
  for (let j = 0; j < NCL; j++) { let m = 0; for (let i = 0; i < NCL; i++) m += W[i * NCL + j] * push[i]; colW[j] = m; }
  const vPf = Float64Array.from(vP), vCf = Float64Array.from(vC);
  return {
    push, call, expl, iters: t, ms: now() - t0, stop, icm: !!g.icm, game: g,
    evPush: k => vPf[k] / rowW[k] / mS / BB,
    evCall: k => (colW[k] > 0 ? vCf[k] / colW[k] / mB / BB : 0),
    // share of hands: how often the small blind shoves, and how often the big blind calls a shove
    pushShare: () => { let a = 0; for (let i = 0; i < NCL; i++) a += PT.classSize(i) * push[i]; return a / 1326; },
    callShare: () => { let a = 0, b = 0; for (let j = 0; j < NCL; j++) { a += colW[j] * call[j]; b += colW[j]; } return b > 0 ? a / b : 0; }
  };
}

/* ---------- the game in a hand ---------- */
/* Player i at one of the two push/fold decisions: the small blind first in (everyone else folded, nothing raised), or
   the big blind facing the small blind's shove. Effective stack 15bb or less. */
function spotOf(G, i, maxBB) {
  if (G.street !== 0 || G.over) return null;
  const n = G.n, sb = PT.sbIdx(n), bb = PT.bbIdx(n);
  if (i !== sb && i !== bb) return null;
  for (const q of G.players) if (q.i !== sb && q.i !== bb && !q.folded) return null;
  const S = G.players[sb], B = G.players[bb];
  if (S.folded || B.folded || B.acted) return null;
  const TS = S.stack + S.committed, TB = B.stack + B.committed;
  if (Math.min(TS, TB) > (maxBB || MAX_BB) * BB) return null;
  let role, cS;
  if (i === sb && G.nRaises === 0 && !S.acted && !S.allIn) { role = 'sb'; cS = S.committed; }
  else if (i === bb && G.nRaises === 1 && G.aggressor === sb && (S.allIn || S.committed >= TB)) {
    role = 'bb';
    const post = G.history.find(x => x.street === 0 && x.i === sb && x.kind === 'post'); cS = post ? post.to : 0;
  } else return null;
  const g = { TS, TB, cS, cB: B.committed, D: PT.potOf(G) - S.total - B.total };
  if (G.prizes && n > 2) {
    const base = G.players.map(q => q.stack + q.committed);
    g.icm = { sb, bb, prizes: G.prizes, stacks: o => { const st = base.slice(); st[sb] = o[0]; st[bb] = o[1]; return st; } };
    g.key = 'icm|' + base.map((x, k) => (k === sb || k === bb ? '*' : x)).join(',') + '|' + G.prizes.join(',');
  } else g.key = 'chip';
  g.key += `|${TS}|${TB}|${cS}|${g.cB}|${g.D}`;
  return { role, sb, bb, g, eff: Math.min(TS, TB) / BB };
}
/* Solutions by game; the bots, the range trackers and the grade ask for the same few games many times */
const CACHE = new Map(), CACHE_MAX = 64;
function solved(g) {
  let s = CACHE.get(g.key);
  if (s) { CACHE.delete(g.key); CACHE.set(g.key, s); return s; }
  s = solve(g);
  CACHE.set(g.key, s);
  if (CACHE.size > CACHE_MAX) CACHE.delete(CACHE.keys().next().value);
  return s;
}
/* The policy at a push/fold decision. Styled opponents (station, nit, maniac) keep their own read under 'act'.
   Between 15bb and 25bb effective the solved game's shove / call shares fade linearly into the regular preflop policy
   (pre), so a bot's play doesn't jump at the edge of the push/fold zone: on a money bubble the solved small blind
   shoves every hand at 15bb while the regular policy raises about 40% at 16bb. The raise size follows the larger part,
   as prePolicy does when it blends its own two policies. */
function policy(G, i, asm, pre) {
  if (asm === 'act' && PT.typeFor(G, i, 'act') !== PT.TYPES.reg) return null;
  const sp = spotOf(G, i, pre ? BLEND_BB : MAX_BB); if (!sp) return null;
  const wt = sp.eff <= MAX_BB ? 1 : (BLEND_BB - sp.eff) / (BLEND_BB - MAX_BB);
  if (wt <= 0) return null;
  const sol = solved(sp.g), p = new Float32Array(NCL * 3), me = G.players[i], sb = sp.role === 'sb';
  for (let k = 0; k < NCL; k++) { const x = sb ? sol.push[k] : sol.call[k]; p[k * 3] = 1 - x; p[k * 3 + (sb ? 2 : 1)] = x; }
  const jamTo = me.committed + me.stack;
  if (!sb) {
    if (wt >= 1 || !pre) return { p, raiseTo: 0, pushFold: 1 };
    const q = pre();
    for (let k = 0; k < NCL * 3; k++) p[k] = wt * p[k] + (1 - wt) * q.p[k];
    return { p, raiseTo: q.raiseTo, pushFold: wt };
  }
  /* The small blind's raise column holds every raise (so fold / call / raise shares stay continuous); jam[] is the part
     of it that shoves (to jamTo). raiseTo is the size of the rest: the regular policy's own raise. reg[] reads a raise
     that is not a shove: the regular policy's raise column (the solved game has no such raise). */
  // (a shove chart from the preflop table brings its own reg: the heuristic policy's raise column)
  const jam = new Float32Array(NCL), q = pre ? pre() : null, reg = q ? (q.reg ? Float32Array.from(q.reg) : Float32Array.from({ length: NCL }, (_, k) => q.p[k * 3 + 2])) : null;
  if (wt >= 1 || !q) { for (let k = 0; k < NCL; k++) jam[k] = p[k * 3 + 2]; return { p, raiseTo: jamTo, jam, jamTo, reg, pushFold: 1 }; }
  const qJam = q.raiseTo >= jamTo || q.raiseTo >= Math.min(me.committed + me.stack, G.players[sp.bb].committed + G.players[sp.bb].stack);
  for (let k = 0; k < NCL; k++) {
    jam[k] = wt * p[k * 3 + 2] + (1 - wt) * (qJam ? q.p[k * 3 + 2] : 0);
    for (let a = 0; a < 3; a++) p[k * 3 + a] = wt * p[k * 3 + a] + (1 - wt) * q.p[k * 3 + a];
  }
  return { p, raiseTo: qJam ? jamTo : q.raiseTo, jam, jamTo, reg, pushFold: wt };
}
/* The hero's push/fold decision in a preflop evaluation: the fold and shove (or call) rows come from the solved game,
   with the solver's frequencies for the hero's hand; other options (a limp, a smaller raise) keep the lookahead's rows. */
function rows(G, h, E) {
  const sp = spotOf(G, h); if (!sp) return false;
  const sol = solved(sp.g), me = G.players[h], k = PT.classOf(me.hand[0], me.hand[1]), L = PT.legal(G, h);
  const iF = E.opts.findIndex(o => o.kind === 'fold');
  const iA = sp.role === 'sb' ? E.opts.findIndex(o => o.kind === 'raise' && o.to >= L.maxTo) : E.opts.findIndex(o => o.kind === 'call');
  if (iF < 0 || iA < 0) return false;
  const fA = sp.role === 'sb' ? sol.push[k] : sol.call[k], evA = sp.role === 'sb' ? sol.evPush(k) : sol.evCall(k);
  E.pfLook = { fold: E.res.base[iF], allin: E.res.base[iA] };
  E.res.base[iF] = Object.assign({}, E.res.base[iF], { ev: 0, freq: 1 - fA, solver: true });
  E.res.base[iA] = Object.assign({}, E.res.base[iA], { ev: evA, freq: fA, solver: true });
  E.method = 'Push/fold CFR'; E.expl = sol.expl / Math.max(1e-9, E.pot / BB);
  E.cfr = { role: sp.role, iters: sol.iters, ms: sol.ms, stop: sol.stop, explBB: sol.expl, icm: sol.icm, pushShare: sol.pushShare(), callShare: sol.callShare() };
  return true;
}

Object.assign(PT, { pushFoldSolve: solve, pushFoldSpot: spotOf, pushFoldPolicy: policy, pushFoldRows: rows, pushFoldPairs: pairCnt, PUSHFOLD_MAX_BB: MAX_BB, PUSHFOLD_BLEND_BB: BLEND_BB,
  pushFoldCache: { clear: () => CACHE.clear(), size: () => CACHE.size } });
})(typeof window !== 'undefined' ? window : globalThis);
