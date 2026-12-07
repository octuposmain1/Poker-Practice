/* How close the trainer's numbers are to exact values: a measurement, not a target.
   Usage: node tests/t_accuracy.js [sections: all | comma list of 1-5] [--json OUT] [--exact FILE]
          [--river-spots N (12)] [--turn-spots N (8)] [--hands N (6)]
   Sections:
     1 hand evaluator: every one of the 133,784,560 seven-card hands, counted by category, against the exact counts
     2 preflop all-in equities: the shipped table (eqdata.js, Monte Carlo with 8,000 samples per matchup, stored in
       steps of 1/250) against exact enumeration of every board. The exact table is made by
       solver-wasm/examples/exact_equity.rs (docs/accuracy/exact_preflop_equity.json); four matchups are enumerated
       again here, in JavaScript, as an independent check of it
     3 push/fold: the shipped solve (the table's equities, the app's 25 ms / 0.005bb stop) against a solve on exact
       equities, at 2–15bb heads-up chip EV: ranges, the EVs the grade shows, and the shipped strategy's
       exploitability in the exact game
     4 river: the app's River CFR grade (its 120 ms budget, WebAssembly as in the app) against a deep solve of the same
       game to 0.01% pot, for the hero's hand and hands sampled from the hero's range; and the deep grade (PT.evaluate
       with deep, what the background worker computes) against the same reference
     5 turn: the app's Street CFR grade (100 ms; buckets and a leaf model one street deep) and the same solver run to
       convergence, against the exact turn→river solve (every river card) of the same turn tree, with a river tree of
       33%, 75% and 150% bets, 2.5x raises and all-in (two raises), solved to 0.1% pot with an 8-minute cap (a spot
       left above 0.2% pot is reported and not compared); and the deep grade, the app's own exact turn solve (its
       lighter river tree, 0.2% pot), against the same reference, with PT.evaluate deep checked to give its values
   Compared for each hand: every option's EV (big blinds from the decision, folding = 0, as the grade shows them), the
   EV loss the grade reports for each option, and the option each calls best. Equilibrium EVs of options a hand never
   plays are not unique, so some of a difference can be another equilibrium rather than an error; the EV loss of the
   option the app calls best, measured in the reference, is the figure that matters for a player.
   Checks (PASS / FAIL) cover the measurement itself: exact counts, the exact table against PAIR_CNT and against the
   JavaScript enumeration, the exact-game evaluator against the solver's own figures. The accuracy is reported. */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const args = process.argv.slice(2);
const optArg = (name, def) => { const i = args.indexOf(name); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const jsonOut = optArg('--json', null), exactArg = optArg('--exact', null);
const N_RIVER = +optArg('--river-spots', 12), N_TURN = +optArg('--turn-spots', 8), N_HANDS = +optArg('--hands', 6);
const SECT = args[0] && args[0] !== 'all' ? new Set(args[0].split(',')) : null;
const want = k => !SECT || SECT.has(String(k));
const ROOT = path.resolve(__dirname, '..'), PUB = path.join(ROOT, 'public'), JS = path.join(PUB, 'js');
const EXACT = exactArg || path.join(ROOT, 'docs', 'accuracy', 'exact_preflop_equity.json');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'session', 'wasm_solver'];
function engine() {
  const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, URL }; ctx.globalThis = ctx; vm.createContext(ctx);
  for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
  ctx.PT.initStrategy();
  return ctx.PT;
}
const PT = engine();
const SP = require('./lib/spots.js')(PT);
const BB = 100, NCL = 169;
let pass = 0, fail = 0; const failed = [], M = {};
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const T0 = Date.now(), lap = () => ((Date.now() - T0) / 1000).toFixed(1) + 's';
const quant = (xs, q) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };
const median = xs => quant(xs, 0.5), maxOf = xs => xs.filter(Number.isFinite).reduce((m, x) => Math.max(m, x), 0);
const meanOf = xs => { const f = xs.filter(Number.isFinite); return f.length ? f.reduce((s, x) => s + x, 0) / f.length : NaN; };
const f2 = x => x.toFixed(2), f3 = x => x.toFixed(3), pts = x => (100 * x).toFixed(2), pct = x => (100 * x).toFixed(2) + '%';
const handStr = k => PT.comboStr(k);
const optName = o => o.kind === 'raise' ? (o.to >= 0 ? 'R' + (o.to / BB).toFixed(1) : 'R') : o.kind;

/* ---------- shared: the exact preflop table ---------- */
let EX = null;
function exactTable() {
  if (EX) return EX;
  if (!fs.existsSync(EXACT)) {
    ok(false, `2 the exact preflop table is at ${path.relative(ROOT, EXACT)} (make it: cd solver-wasm && cargo run --release --example exact_equity -- ../docs/accuracy/exact_preflop_equity.json)`);
    return null;
  }
  EX = JSON.parse(fs.readFileSync(EXACT, 'utf8'));
  return EX;
}

/* ---------- 1. the hand evaluator ---------- */
if (want(1)) {
  console.log('\n== 1 hand evaluator: every seven-card hand ==');
  const NAMES = ['high card', 'one pair', 'two pair', 'three of a kind', 'straight', 'flush', 'full house', 'four of a kind', 'straight flush'];
  // the number of seven-card hands whose best five cards fall in each category (C(52,7) = 133,784,560 in all)
  const EXACT7 = [23294460, 58627800, 31433400, 6461620, 6180020, 4047644, 3473184, 224848, 41584], ROYAL = 4324;
  const cnt = new Float64Array(9), B = new Uint8Array(7), ev = PT.evalCards, t = Date.now();
  let royal = 0;
  for (let a = 0; a < 46; a++) { B[0] = a;
    for (let b = a + 1; b < 47; b++) { B[1] = b;
      for (let c = b + 1; c < 48; c++) { B[2] = c;
        for (let d = c + 1; d < 49; d++) { B[3] = d;
          for (let e = d + 1; e < 50; e++) { B[4] = e;
            for (let f = e + 1; f < 51; f++) { B[5] = f;
              for (let g = f + 1; g < 52; g++) { B[6] = g; const s = ev(B, 7); cnt[s >> 20]++; if (s === 0x80000c) royal++; } } } } } } }
  const sec = (Date.now() - t) / 1000;
  NAMES.forEach((n, i) => console.log(`   ${n.padEnd(16)} ${String(cnt[i]).padStart(10)}  exact ${String(EXACT7[i]).padStart(10)}  ${cnt[i] === EXACT7[i] ? 'same' : 'DIFFERENT'}`));
  console.log(`   ${'royal flush'.padEnd(16)} ${String(royal).padStart(10)}  exact ${String(ROYAL).padStart(10)}`);
  const total = cnt.reduce((s, x) => s + x, 0);
  ok(total === 133784560 && EXACT7.every((x, i) => cnt[i] === x) && royal === ROYAL, `1 evalCards over all ${total.toLocaleString('en-US')} seven-card hands: every category count is exact (${sec.toFixed(1)} s)`);
  M.evaluator = { counts: Array.from(cnt), exact: EXACT7, royal, sec };
}

/* ---------- 2. preflop all-in equities ---------- */
const PERMS = (() => { const out = []; for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) for (let c = 0; c < 4; c++) for (let d = 0; d < 4; d++) if (new Set([a, b, c, d]).size === 4) out.push([a, b, c, d]); return out; })();
/* a class matchup's equity by enumerating all C(48,5) boards for each suit-isomorphic pair of combos, in JavaScript */
function classMatchupJS(ci, cj) {
  const groups = new Map();
  for (const x of PT.CLASS_COMBOS[ci]) for (const y of PT.CLASS_COMBOS[cj]) {
    const a = PT.CA[x], b = PT.CB[x], c = PT.CA[y], d = PT.CB[y];
    if (a === c || a === d || b === c || b === d) continue;
    let best = Infinity;
    for (const p of PERMS) {
      const m = v => (v & ~3) | p[v & 3], h1 = [m(a), m(b)].sort((u, v) => u - v), h2 = [m(c), m(d)].sort((u, v) => u - v);
      best = Math.min(best, ((h1[0] * 52 + h1[1]) * 52 + h2[0]) * 52 + h2[1]);
    }
    const g = groups.get(best); if (g) g.n++; else groups.set(best, { n: 1, cards: [a, b, c, d] });
  }
  let win = 0, tie = 0, tot = 0;
  const B1 = new Uint8Array(7), B2 = new Uint8Array(7), ev = PT.evalCards;
  for (const { n, cards } of groups.values()) {
    const rest = []; for (let c = 0; c < 52; c++) if (!cards.includes(c)) rest.push(c);
    B1[0] = cards[0]; B1[1] = cards[1]; B2[0] = cards[2]; B2[1] = cards[3];
    let w = 0, t = 0, m = 0; const L = rest.length;
    for (let i = 0; i < L; i++) { B1[2] = B2[2] = rest[i];
      for (let j = i + 1; j < L; j++) { B1[3] = B2[3] = rest[j];
        for (let k = j + 1; k < L; k++) { B1[4] = B2[4] = rest[k];
          for (let l = k + 1; l < L; l++) { B1[5] = B2[5] = rest[l];
            for (let q = l + 1; q < L; q++) { B1[6] = B2[6] = rest[q];
              const s1 = ev(B1, 7), s2 = ev(B2, 7); m++; if (s1 > s2) w++; else if (s1 === s2) t++; } } } } }
    win += n * w; tie += n * t; tot += n * m;
  }
  return { eq: (win + tie / 2) / tot, configs: groups.size };
}
if (want(2)) {
  console.log('\n== 2 preflop all-in equities: the shipped table against exact enumeration ==');
  const X = exactTable();
  if (X) {
    const P = PT.pushFoldPairs();
    let pm = 0, sym = 0;
    for (let i = 0; i < NCL; i++) for (let j = 0; j < NCL; j++) {
      const k = i * NCL + j; if (X.pairs[k] !== (i === j ? P[k] / 2 : P[k])) pm++;
      if (i !== j) sym = Math.max(sym, Math.abs(X.eq[k] + X.eq[j * NCL + i] - 1));
    }
    ok(pm === 0 && X.boards === 2598960, `2 exact table: ${X.boards.toLocaleString('en-US')} boards (${X.classes.toLocaleString('en-US')} suit-isomorphism classes), every class pair's card-disjoint combo pairs equal PAIR_CNT (${pm} differ)`);
    ok(sym < 1e-9, `2 exact table: equity(A vs B) + equity(B vs A) = 1 for every pair (worst ${sym.toExponential(1)})`);
    const CHECK = [['AA', 'KK'], ['AKs', 'QQ'], ['72o', 'AA'], ['T9s', '66']];
    let worstJS = 0; const t = Date.now();
    for (const [a, b] of CHECK) {
      const i = PT.parseClass(a), j = PT.parseClass(b), r = classMatchupJS(i, j), x = X.eq[i * NCL + j];
      worstJS = Math.max(worstJS, Math.abs(r.eq - x));
      console.log(`   ${(a + ' vs ' + b).padEnd(11)} JavaScript enumeration ${pct(r.eq).padStart(7)} (${r.configs} suit patterns)   exact table ${pct(x).padStart(7)}   shipped table ${pct(PT.eqClass(i, j)).padStart(7)}`);
    }
    ok(worstJS < 1e-9, `2 the exact table matches a separate JavaScript enumeration on ${CHECK.length} matchups (worst |Δ| ${worstJS.toExponential(1)}, ${((Date.now() - t) / 1000).toFixed(1)} s)`);
    // the shipped table's error
    const d = [], ad = [], z = []; let wsum = 0, wabs = 0;
    for (let i = 0; i < NCL; i++) for (let j = 0; j < NCL; j++) {
      if (i === j) continue;
      const k = i * NCL + j, e = X.eq[k], dd = PT.eqClass(i, j) - e, w = P[k];
      d.push(dd); ad.push(Math.abs(dd)); wsum += w; wabs += w * Math.abs(dd);
      z.push(dd / Math.sqrt(e * (1 - e) / 8000 + 1 / 250 / 250 / 12));
    }
    const zsd = Math.sqrt(meanOf(z.map(x => x * x))), over1 = ad.filter(x => x > 0.01).length, over2 = ad.filter(x => x > 0.02).length;
    console.log(`   shipped table − exact over ${ad.length.toLocaleString('en-US')} class matchups: mean |Δ| ${pts(meanOf(ad))} points (weighted by how often each matchup is dealt ${pts(wabs / wsum)}), median ${pts(median(ad))}, p95 ${pts(quant(ad, 0.95))}, max ${pts(maxOf(ad))}`);
    console.log(`   ${over1} matchups (${pct(over1 / ad.length)}) off by more than 1 point, ${over2} by more than 2; mean signed error ${pts(meanOf(d))} points`);
    console.log(`   in standard errors of 8,000-sample Monte Carlo plus the 1/250 rounding: spread ${zsd.toFixed(2)} (pure sampling noise gives 1.00)`);
    const worst = []; for (let i = 0; i < NCL; i++) for (let j = 0; j < NCL; j++) if (i !== j) worst.push([Math.abs(PT.eqClass(i, j) - X.eq[i * NCL + j]), i, j]);
    worst.sort((a, b) => b[0] - a[0]);
    console.log('   largest errors: ' + worst.slice(0, 6).map(([, i, j]) => `${PT.className(i)} vs ${PT.className(j)} ${pct(PT.eqClass(i, j))} (exact ${pct(X.eq[i * NCL + j])})`).join('; '));
    // each class against a random hand: the errors average out over a range
    const vr = []; let worstR = [0, 0];
    for (let i = 0; i < NCL; i++) {
      let a = 0, b = 0, w = 0; for (let j = 0; j < NCL; j++) { const k = i * NCL + j, x = i === j ? P[k] : P[k]; if (!x) continue; a += x * PT.eqClass(i, j); b += x * X.eq[k]; w += x; }
      const dd = Math.abs(a - b) / w; vr.push(dd); if (dd > worstR[0]) worstR = [dd, i];
    }
    console.log(`   each class against a random hand: mean |Δ| ${pts(meanOf(vr))} points, max ${pts(maxOf(vr))} (${PT.className(worstR[1])})`);
    M.equity = { matchups: ad.length, meanAbs: meanOf(ad), weightedMeanAbs: wabs / wsum, median: median(ad), p95: quant(ad, 0.95), max: maxOf(ad), over1, over2, bias: meanOf(d), zSpread: zsd, vsRandomMeanAbs: meanOf(vr), vsRandomMax: maxOf(vr),
      worst: worst.slice(0, 10).map(([x, i, j]) => ({ hand: PT.className(i), vs: PT.className(j), table: PT.eqClass(i, j), exact: X.eq[i * NCL + j] })),
      checks: CHECK.map(([a, b]) => { const i = PT.parseClass(a), j = PT.parseClass(b); return { hand: a, vs: b, exact: X.eq[i * NCL + j], table: PT.eqClass(i, j) }; }) };
  }
}

/* ---------- 3. push/fold ---------- */
/* a heads-up push/fold game's values with the exact equities (chip EV): each class's shove and call values relative to
   folding, and each player's gain from best-responding, as pushfold_cfr.js computes them */
function exactPushFold(g, X, push, call) {
  const W = PT.pushFoldPairs(), Xs = Math.min(g.TS, g.TB);
  const O = { sf: [g.TS - g.cS, g.TB + g.D + g.cS], bf: [g.TS + g.D + g.cB, g.TB - g.cB], sw: [g.TS + Xs + g.D, g.TB - Xs], bw: [g.TS - Xs, g.TB + Xs + g.D] };
  const vP = new Float64Array(NCL), vC = new Float64Array(NCL), rowW = new Float64Array(NCL), colW = new Float64Array(NCL);
  let tot = 0;
  for (let i = 0; i < NCL; i++) for (let j = 0; j < NCL; j++) {
    const w = W[i * NCL + j]; if (!w) continue;
    const e = X.eq[i * NCL + j];
    vP[i] += w * (O.bf[0] - O.sf[0]) + w * (e * O.sw[0] + (1 - e) * O.bw[0] - O.bf[0]) * call[j];
    vC[j] += w * ((1 - e) * O.bw[1] + e * O.sw[1] - O.bf[1]) * push[i];
    rowW[i] += w; colW[j] += w * push[i]; tot += w;
  }
  let gS = 0, gB = 0;
  for (let i = 0; i < NCL; i++) { gS += Math.max(0, vP[i]) - push[i] * vP[i]; gB += Math.max(0, vC[i]) - call[i] * vC[i]; }
  return { expl: (gS + gB) / 2 / tot / BB, gS: gS / tot / BB, gB: gB / tot / BB, evPush: k => vP[k] / rowW[k] / BB, evCall: k => (colW[k] > 0 ? vC[k] / colW[k] / BB : 0) };
}
if (want(3)) {
  console.log('\n== 3 push/fold (heads-up, chip EV, no antes): the shipped solve against a solve on exact equities ==');
  const X = exactTable();
  if (X) {
    const PX = engine(); PX.eqClass = (i, j) => X.eq[i * NCL + j];
    const rows = []; let evCheck = 0;
    console.log('   stack  push% shipped/exact  call% shipped/exact  classes that switch (SB / BB)  worst EV shown  shipped strategy exploitable in the exact game');
    for (let S = 2; S <= 15; S++) {
      const g = { TS: S * BB, TB: S * BB, cS: BB / 2, cB: BB, D: 0 };
      const app = PT.pushFoldSolve(g), ref = PX.pushFoldSolve(g, { maxIter: 100000, maxMs: 1e9, target: 1e-6 });
      const eA = exactPushFold(g, X, app.push, app.call), eR = exactPushFold(g, X, ref.push, ref.call);
      evCheck = Math.max(evCheck, Math.abs(eR.expl - ref.expl));
      const flipS = [], flipB = []; let dEV = 0, dEVname = '';
      for (let k = 0; k < NCL; k++) {
        if (Math.abs(app.push[k] - ref.push[k]) > 0.5) flipS.push(PT.className(k) + (app.push[k] > ref.push[k] ? '+' : '−'));
        if (Math.abs(app.call[k] - ref.call[k]) > 0.5) flipB.push(PT.className(k) + (app.call[k] > ref.call[k] ? '+' : '−'));
        const x = Math.abs(app.evPush(k) - ref.evPush(k)); if (x > dEV) { dEV = x; dEVname = 'push ' + PT.className(k); }
        if (ref.call[k] > 0.5 || app.call[k] > 0.5) { const y = Math.abs(app.evCall(k) - ref.evCall(k)); if (y > dEV) { dEV = y; dEVname = 'call ' + PT.className(k); } }
      }
      const r = { stack: S, pushApp: app.pushShare(), pushRef: ref.pushShare(), callApp: app.callShare(), callRef: ref.callShare(), flipS, flipB, maxEVdiff: dEV, maxEVat: dEVname,
        explApp: eA.expl, explAppOwn: app.expl, explRef: eR.expl, itersApp: app.iters, msApp: app.ms };
      rows.push(r);
      console.log(`   ${String(S).padStart(3)}bb  ${pct(r.pushApp).padStart(6)} / ${pct(r.pushRef).padStart(6)}    ${pct(r.callApp).padStart(6)} / ${pct(r.callRef).padStart(6)}    ${(flipS.join(' ') || '–').padEnd(14)} / ${(flipB.join(' ') || '–').padEnd(14)}  ${f3(dEV)}bb (${dEVname})  ${f3(1000 * r.explApp)} mbb per deal (its own table says ${f3(1000 * app.expl)})`);
    }
    ok(evCheck < 1e-9, `3 the exact-game evaluator reproduces the push/fold solver's own exploitability on exact equities (worst |Δ| ${evCheck.toExponential(1)} bb)`);
    M.pushfold = rows;
  }
}

/* ---------- shared for 4 and 5: the WebAssembly solver, sampled hands and the comparison ---------- */
let WASM = null;
function wasmOn() {
  if (WASM !== null) return WASM;
  try {
    const st = require(path.join(PUB, 'pkg-st', 'solver_wasm.js'));
    st.initSync({ module: fs.readFileSync(path.join(PUB, 'pkg-st', 'solver_wasm_bg.wasm')) });
    PT.wasmUse(st, 'st', 1); PT.wasmWarm(); WASM = true;
  } catch (e) { console.log('   pkg-st did not load: ' + (e && e.message || e)); WASM = false; }
  return WASM;
}
function rng(seed) { let s = (seed >>> 0) || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }
/* the hero's hand (when its range holds it) and hands drawn from the hero's range by weight, without replacement:
   indices into the solve's combo list */
function sampleHands(spec, seed, n) {
  const w = spec.w[spec.hp], out = [];
  if (spec.heroIdx >= 0 && w[spec.heroIdx] > 0) out.push(spec.heroIdx);
  const R = rng(seed * 7919 + 17), left = []; for (let i = 0; i < w.length; i++) if (w[i] > 0 && i !== spec.heroIdx) left.push(i);
  while (out.length < n && left.length) {
    let tot = 0; for (const i of left) tot += w[i];
    let x = R() * tot, at = 0; for (; at < left.length - 1; at++) { x -= w[left[at]]; if (x <= 0) break; }
    out.push(left[at]); left.splice(at, 1);
  }
  return out;
}
/* each option's action on the solver's tree, as rowsFromDecision (evaluate.js) maps them */
const actIndex = (opts, acts, eff) => opts.map(o => o.kind === 'raise' ? acts.findIndex(a => (a.kind === 'bet' || a.kind === 'raise') && a.to === Math.round(Math.min(o.to, eff))) : acts.findIndex(a => a.kind === o.kind));
/* compare the app's rows with the reference's EVs (bb) and frequencies for one hand */
function compare(opts, rows, ref, refFreq, pot) {
  const app = rows.map(r => r.ev), n = opts.length;
  const best = xs => xs.reduce((b, x, i) => (x > xs[b] + 1e-12 ? i : b), 0);
  const bA = best(app), bR = best(ref), mA = app[bA], mR = ref[bR];
  let dEV = 0, dLoss = 0;
  for (let i = 0; i < n; i++) { dEV = Math.max(dEV, Math.abs(app[i] - ref[i])); dLoss = Math.max(dLoss, Math.abs((mA - app[i]) - (mR - ref[i]))); }
  const loss = mR - ref[bA];
  // options the reference plays with this hand (≥ 5%): their EVs are the hand's value and pinned down; an option it never
  // plays is worth less by an amount that differs between equilibria (how the opponent would answer a line nobody takes)
  let dPlayed = 0, dOther = 0;
  if (refFreq) for (let i = 0; i < n; i++) { const x = Math.abs(app[i] - ref[i]); if (refFreq.f[i] >= 0.05 || i === bR) dPlayed = Math.max(dPlayed, x); else dOther = Math.max(dOther, x); }
  // the solver's mix for this hand against the reference's: total variation distance
  let tv = 0; if (refFreq) { const seen = new Set(); for (let i = 0; i < n; i++) { const key = refFreq.key[i]; if (seen.has(key)) continue; seen.add(key); tv += Math.abs((rows[i].freq || 0) - refFreq.f[i]); } tv /= 2; }
  return { app, ref, dEV, dEVpot: dEV * BB / pot, dPlayed, dPlayedPot: dPlayed * BB / pot, dOther, dLoss, dLossPot: dLoss * BB / pot, bestApp: bA, bestRef: bR, agree: bA === bR || loss < 1e-9, loss, lossPot: loss * BB / pot, tv };
}
function summarize(label, C) {
  const dEV = C.map(c => c.dEV), dLoss = C.map(c => c.dLoss), lossPot = C.map(c => c.lossPot), dEVpot = C.map(c => c.dEVpot);
  const agree = C.filter(c => c.agree).length, close = C.filter(c => c.lossPot <= 0.01).length;
  const s = {
    label, hands: C.length, dPlayedMedian: median(C.map(c => c.dPlayed)), dPlayedP90: quant(C.map(c => c.dPlayed), 0.9), dPlayedMax: maxOf(C.map(c => c.dPlayed)),
    dPlayedPotMedian: median(C.map(c => c.dPlayedPot)), dPlayedPotMax: maxOf(C.map(c => c.dPlayedPot)), dOtherMedian: median(C.map(c => c.dOther)), dOtherMax: maxOf(C.map(c => c.dOther)), dEVmedian: median(dEV), dEVp90: quant(dEV, 0.9), dEVmax: maxOf(dEV), dEVpotMedian: median(dEVpot), dEVpotMax: maxOf(dEVpot),
    dLossMedian: median(dLoss), dLossP90: quant(dLoss, 0.9), dLossMax: maxOf(dLoss), agree, within1pct: close, lossPotMean: meanOf(lossPot), lossPotMax: maxOf(lossPot), lossBBmax: maxOf(C.map(c => c.loss)), tvMedian: median(C.map(c => c.tv))
  };
  console.log(`   ${label}: ${s.hands} hands`);
  console.log(`     EV of the options the reference plays with the hand, worst per hand: median ${f3(s.dPlayedMedian)}bb, p90 ${f3(s.dPlayedP90)}bb, max ${f3(s.dPlayedMax)}bb (as % of the pot: median ${pct(s.dPlayedPotMedian)}, max ${pct(s.dPlayedPotMax)})`);
  console.log(`     EV of the options it never plays with the hand, worst per hand: median ${f3(s.dOtherMedian)}bb, max ${f3(s.dOtherMax)}bb`);
  console.log(`     any option's EV, worst per hand: median ${f3(s.dEVmedian)}bb, p90 ${f3(s.dEVp90)}bb, max ${f3(s.dEVmax)}bb (as % of the pot: median ${pct(s.dEVpotMedian)}, max ${pct(s.dEVpotMax)})`);
  console.log(`     the EV loss the grade reports, worst per hand: median ${f3(s.dLossMedian)}bb, p90 ${f3(s.dLossP90)}bb, max ${f3(s.dLossMax)}bb`);
  console.log(`     best option: the same in ${agree}/${s.hands}; the app's best costs (in the reference) ≤ 1% pot in ${close}/${s.hands}, mean ${pct(s.lossPotMean)}, max ${pct(s.lossPotMax)} of the pot (${f3(s.lossBBmax)}bb)`);
  console.log(`     the hand's solver mix against the reference's: median total variation ${f3(s.tvMedian)}`);
  return s;
}
const restoreHand = (G, h, hand) => { G.players[h].hand = hand.slice(); };
/* spots from seeds spread across the 32-bit range: the game's generator (xorshift) gives nearly the same first draw for
   neighbouring seeds, so consecutive seeds (as tests/lib/spots.js steps them) share whatever that draw decides */
function spreadSpots(street, n, opt, base, keep) {
  const out = [];
  for (let i = 0; out.length < n && i < n * 80; i++) {
    const seed = (base + i * 0x9E3779B1) >>> 0, G = SP.spotAt(street, seed, typeof opt === 'function' ? opt(out.length) : opt);
    if (G && keep(G)) out.push({ G, seed });
  }
  return out;
}

/* ---------- 4. river ---------- */
if (want(4)) {
  console.log('\n== 4 river: the app\'s River CFR grade against a deep solve of the same game ==');
  if (wasmOn()) {
    const spots = [
      ...spreadSpots(3, N_RIVER, k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false }), 71000, G => SP.nLive(G) === 2 && !G.prizes),
      ...spreadSpots(3, Math.ceil(N_RIVER / 2), { format: 'mtt', stage: 'bubble', tableSize: 9 }, 72000, G => SP.nLive(G) === 2 && G.n === 4 && !!G.prizes)];
    const C = [], CD = [], spotsOut = [];
    for (const { G, seed } of spots) {
      const h = G.hero, hand0 = G.players[h].hand.slice(), E0 = PT.evaluate(G, h, {});
      if (E0.method !== 'River CFR') { console.log(`   #${seed}: graded by ${E0.method}, skipped`); continue; }
      const sizes = E0.opts.filter(o => o.kind === 'raise').map(o => o.to), t = Date.now();
      const D = PT.riverDecision(G, h, 'base', sizes, { solve: { maxMs: 1e9, maxIter: 20000, target: 0.0001 } });
      const refMs = Date.now() - t, sp = D.spec, at = actIndex(E0.opts, D.v.acts, sp.eff);
      const hands = sampleHands(sp, seed, N_HANDS), rowsOut = [];
      for (const idx of hands) {
        const k = sp.keep[idx]; G.players[h].hand = [PT.CA[k], PT.CB[k]];
        const E = PT.evaluate(G, h, {});
        if (E.method !== 'River CFR') continue;
        const v = D.sol.valuesAt(D.node, idx), bb = D.toBB(v.vals);
        const ref = at.map((j, i) => E.opts[i].kind === 'fold' ? 0 : bb[j]), refFreq = { key: at, f: at.map(j => v.freq[j]) };
        const c = compare(E.opts, E.res.base, ref, refFreq, E.pot);
        c.hand = handStr(k); c.hero = idx === sp.heroIdx; c.freqRef = refFreq.f; c.appExpl = E.expl; c.appIters = E.cfr && E.cfr.iters;
        // the app re-solves from the decision when the opponent's line is (almost) never taken in its solve; the two
        // solves can decide that differently, and then they value the hand against different ranges
        c.rerootDiffers = !!E.cfr.rerooted !== !!D.rerooted;
        // the deep grade (the background worker's): PT.evaluate with deep, no clock (as on a fast machine)
        const Ed = PT.evaluate(G, h, { deep: true, budget: { maxMs: 1e9, lockMs: 1e9 } });
        if (!Ed.fail) { const cd = compare(Ed.opts, Ed.res.base, ref, refFreq, Ed.pot); cd.rerootDiffers = !!Ed.cfr.rerooted !== !!D.rerooted; CD.push(cd); c.deep = cd.app; c.dEVdeep = cd.dEV; c.lossPotDeep = cd.lossPot; c.rerootDiffersDeep = cd.rerootDiffers; }
        else { CD.push({ failed: Ed.fail }); c.deepFail = Ed.fail; }
        C.push(c); rowsOut.push(c);
      }
      restoreHand(G, h, hand0);
      const worst = rowsOut.reduce((m, c) => Math.max(m, c.dEV), 0), lossMax = rowsOut.reduce((m, c) => Math.max(m, c.lossPot), 0);
      const nDiff = rowsOut.filter(c => c.rerootDiffers).length;
      const rr = nDiff ? ` — RE-ROOT DIFFERS for ${nDiff}/${rowsOut.length} hands (reference ${D.rerooted ? 'solved from the decision' : 'kept the whole street'})` : '';
      console.log(`   #${seed} ${G.n}-handed ${G.cfg.format}${G.prizes ? ' ICM' : ''}: app ${pct(E0.expl)} pot, ${E0.cfr.iters} iterations; reference ${pct(D.sol.exploitPct)} pot, ${D.sol.iters} iterations, ${refMs} ms; ${rowsOut.length} hands: worst option EV ${f3(worst)}bb, worst cost of the app's best ${pct(lossMax)} pot${rr}`);
      spotsOut.push({ seed, icm: !!G.prizes, appExpl: E0.expl, appIters: E0.cfr.iters, refRerooted: !!D.rerooted, refExpl: D.sol.exploitPct, refIters: D.sol.iters, hands: rowsOut.map(c => ({ hand: c.hand, hero: c.hero, opts: E0.opts.map(optName), app: c.app, ref: c.ref, dEV: c.dEV, dPlayed: c.dPlayed, dOther: c.dOther, freqRef: c.freqRef, dLoss: c.dLoss, agree: c.agree, lossPot: c.lossPot, tv: c.tv, rerootDiffers: c.rerootDiffers, deep: c.deep, dEVdeep: c.dEVdeep, lossPotDeep: c.lossPotDeep, rerootDiffersDeep: c.rerootDiffersDeep, deepFail: c.deepFail })) });
    }
    const S = summarize('River CFR at the app\'s budget (the quick grade) against the deep solve', C);
    const Cs = C.filter(c => !c.rerootDiffers), S2 = Cs.length < C.length ? summarize(`the same without the ${C.length - Cs.length} hands where the app and the reference re-root differently`, Cs) : null;
    ok(spotsOut.length > 0 && spotsOut.every(s => s.refExpl <= 0.0002), `4 every reference river solve reached 0.02% pot or better (worst ${pct(maxOf(spotsOut.map(s => s.refExpl)))})`);
    const CDok = CD.filter(c => !c.failed), SD = summarize('the deep grade (River CFR to 0.01% pot, in the background) against the deep solve', CDok);
    const nRe = CDok.filter(c => c.rerootDiffers).length;
    ok(CDok.length === CD.length && nRe === 0 && SD.lossPotMax <= 0.001, `4 deep river grade: ${CDok.length}/${CD.length} hands graded, re-rooted as the reference for all but ${nRe}, its best costs at most ${pct(SD.lossPotMax)} pot (limit 0.1%), played-option EV max ${f3(SD.dPlayedMax)}bb`);
    M.river = { summary: S, sameRoot: S2, deep: SD, spots: spotsOut };
  }
}

/* ---------- 5. turn ---------- */
const TURN_TREE = { bets: [0.33, 0.75, 1.5], raises: [2.5], allIn: true, maxRaises: 3 }; // Street CFR's turn tree (street_cfr.js)
const RIVER_TREE = { bets: [0.33, 0.75, 1.5], raises: [2.5], allIn: true, maxRaises: 2 };
/* the exact solve stops at 0.1% pot or after 8 minutes; a spot it leaves above 0.2% is reported and left out (deep
   200bb trees hold up to about 1,500 nodes per river card set, and single-threaded they need minutes) */
const EXACT_TURN_TARGET = 0.001, EXACT_TURN_MS = 8 * 60 * 1000, EXACT_TURN_KEEP = 0.002;
if (want(5)) {
  console.log('\n== 5 turn: the app\'s Street CFR grade against the exact turn→river solve ==');
  if (wasmOn()) {
    const spots = spreadSpots(2, N_TURN, k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false }), 73000, G => SP.nLive(G) === 2 && !G.prizes);
    const CA = [], CC = [], CDT = [], deepPath = [], spotsOut = [], tooSlow = [];
    for (const { G, seed } of spots) {
      const h = G.hero, hand0 = G.players[h].hand.slice(), E0 = PT.evaluate(G, h, {});
      if (E0.method !== 'Street CFR') { console.log(`   #${seed}: graded by ${E0.method}, skipped`); continue; }
      const sizes = E0.opts.filter(o => o.kind === 'raise').map(o => o.to);
      const spec = PT.wasmTurnSpec(G, h, 'base', sizes);
      if (!spec) { console.log(`   #${seed}: no exact turn spot, skipped`); continue; }
      spec.tree = Object.assign({}, spec.tree, TURN_TREE); spec.riverTree = Object.assign({}, RIVER_TREE);
      Object.assign(spec, { maxIter: 3000, maxMs: EXACT_TURN_MS, target: EXACT_TURN_TARGET, checkEvery: 25 });
      const sol = PT.wasmTurn(spec), node = sol.nodeAt(spec.tree.line);
      if (sol.exploitPct > EXACT_TURN_KEEP) {
        console.log(`   #${seed} ${G.board.map(PT.cardStr).join('')}: the exact solve (${sol.nodes} nodes) reached only ${pct(sol.exploitPct)} pot in ${(sol.ms / 1000).toFixed(0)} s (${sol.iters} iterations), left out`);
        tooSlow.push({ seed, nodes: sol.nodes, iters: sol.iters, expl: sol.exploitPct, ms: Math.round(sol.ms) }); sol.free(); continue;
      }
      if (node < 0) { console.log(`   #${seed}: the line is not on the exact tree, skipped`); sol.free(); continue; }
      const nv = sol.nodeValues(node), nd = sol.tree[node], c = [nd.c0, nd.c1], ch = c[spec.hp], N = sol.N, at = actIndex(E0.opts, nv.acts, spec.eff);
      // how much of the opponent's range takes the line to the hero's decision in the exact solve
      const ro = sol.reachAt(node)[1 - spec.hp], w0 = spec.w[1 - spec.hp];
      let rs = 0, ws = 0; for (let i = 0; i < N; i++) { rs += ro[i]; ws += w0[i]; }
      const lineShare = ws > 0 ? rs / ws : 0;
      const hands = sampleHands(spec, seed, N_HANDS), rowsOut = [];
      let streetExpl = [], convExpl = [];
      for (const idx of hands) {
        const k = spec.keep[idx]; G.players[h].hand = [PT.CA[k], PT.CB[k]];
        const ref = at.map((j, i) => E0.opts[i].kind === 'fold' ? 0 : PT.cfrToBB(spec, G, h, nv.vals[j * N + idx], ch, c));
        if (ref.some(x => !Number.isFinite(x))) continue;
        const refFreq = { key: at, f: at.map(j => nv.strat[j * N + idx]) };
        const Ea = PT.evaluate(G, h, {}), Ec = PT.evaluate(G, h, { budget: { maxMs: 1e9, maxIter: 4000, target: 0.0005, minIter: 0 } });
        if (Ea.method !== 'Street CFR' || Ec.method !== 'Street CFR') continue;
        const a = compare(Ea.opts, Ea.res.base, ref, refFreq, Ea.pot), cc = compare(Ec.opts, Ec.res.base, ref, refFreq, Ec.pot);
        a.hand = cc.hand = handStr(k); a.hero = cc.hero = idx === spec.heroIdx;
        CA.push(a); CC.push(cc); streetExpl.push(Ea.expl); convExpl.push(Ec.expl);
        rowsOut.push({ hand: a.hand, hero: a.hero, opts: Ea.opts.map(optName), ref, app: a.app, conv: cc.app, dEVapp: a.dEV, dEVconv: cc.dEV, dPlayedApp: a.dPlayed, dPlayedConv: cc.dPlayed, freqRef: refFreq.f, lossApp: a.lossPot, lossConv: cc.lossPot, agreeApp: a.agree, agreeConv: cc.agree, appExpl: Ea.expl, convExpl: Ec.expl, tvApp: a.tv, tvConv: cc.tv,
          rerootApp: !!Ea.cfr.rerooted, rerootConv: !!Ec.cfr.rerooted });
        rowsOut[rowsOut.length - 1].k = k; rowsOut[rowsOut.length - 1].refFreq = refFreq;
      }
      restoreHand(G, h, hand0);
      const s = { seed, line: spec.tree.line.map(x => x.kind + (x.to ? x.to : '')).join(' ') || 'first to act', lineShare, board: G.board.map(PT.cardStr).join(''), tableSize: G.n, P0: spec.P0, eff: spec.eff, nodes: sol.nodes, N, iters: sol.iters, refExpl: sol.exploitPct, refMs: Math.round(sol.ms), memoryMB: Math.round(sol.memory / 1048576), hands: rowsOut };
      sol.free();
      /* The deep grade: the app's exact turn solve (wasm_solver.js's first deep tree, DEEP_BUDGET.turn's target, no clock),
         read for the same hands from one solve; and PT.evaluate with deep on the hero's own hand, which must give the
         same values (the app's path to that solve) */
      const DT = PT.WASM_DEEP_TREES[0], DB = PT.DEEP_BUDGET.turn, dspec = PT.wasmTurnSpec(G, h, 'base', sizes);
      dspec.tree = Object.assign({}, dspec.tree, DT.turn); dspec.riverTree = Object.assign({}, DT.river);
      Object.assign(dspec, { maxIter: DB.maxIter, maxMs: 1e9, target: DB.target, checkEvery: 25 });
      const dsol = PT.wasmTurn(dspec), dnode = dsol.nodeAt(dspec.tree.line), dnv = dsol.nodeValues(dnode), dnd = dsol.tree[dnode], dc = [dnd.c0, dnd.c1], dat = actIndex(E0.opts, dnv.acts, dspec.eff);
      const deepRow = idx => dat.map((j, i) => ({ ev: E0.opts[i].kind === 'fold' ? 0 : PT.cfrToBB(dspec, G, h, dnv.vals[j * dsol.N + idx], dc[dspec.hp], dc), freq: dnv.strat[j * dsol.N + idx] }));
      for (const r of rowsOut) {
        const idx = dspec.keep.indexOf(r.k); if (idx < 0) continue;
        G.players[h].hand = [PT.CA[r.k], PT.CB[r.k]];
        const cd = compare(E0.opts, deepRow(idx), r.ref, r.refFreq, E0.pot);
        CDT.push(cd); r.deep = cd.app; r.dEVdeep = cd.dEV; r.dPlayedDeep = cd.dPlayed; r.lossDeep = cd.lossPot; r.agreeDeep = cd.agree;
      }
      restoreHand(G, h, hand0);
      const heroRow = deepRow(dspec.heroIdx);
      s.deep = { trees: DT.name, nodes: dsol.nodes, iters: dsol.iters, expl: dsol.exploitPct, ms: Math.round(dsol.ms), memoryMB: Math.round(dsol.memory / 1048576) };
      dsol.free();
      const Ed = PT.evaluate(G, h, { deep: true, budget: { maxMs: 1e9 } });
      const appDiff = Ed.fail ? Infinity : Ed.opts.reduce((m, o, i) => Math.max(m, Math.abs(Ed.res.base[i].ev - heroRow[i].ev)), 0);
      deepPath.push({ seed, fail: Ed.fail || null, method: Ed.method, diff: appDiff, rerooted: !Ed.fail && !!Ed.cfr.rerooted });
      s.deep.appPath = { fail: Ed.fail || null, maxDiff: appDiff };
      for (const r of rowsOut) { delete r.k; delete r.refFreq; }
      console.log(`   #${seed} deep grade: ${s.deep.nodes} nodes, ${s.deep.iters} iterations, ${pct(s.deep.expl)} pot, ${(s.deep.ms / 1000).toFixed(1)} s, ${s.deep.memoryMB} MB; worst option EV ${f3(rowsOut.reduce((m, r) => Math.max(m, r.dEVdeep || 0), 0))}bb; PT.evaluate deep on the hero's hand ${Ed.fail ? 'FAILED: ' + Ed.fail : `${Ed.method}, within ${appDiff.toExponential(1)}bb of the same solve`}`);
      spotsOut.push(s);
      const wA = rowsOut.reduce((m, r) => Math.max(m, r.dEVapp), 0), wC = rowsOut.reduce((m, r) => Math.max(m, r.dEVconv), 0), nRe = rowsOut.filter(r => r.rerootApp || r.rerootConv).length;
      console.log(`   #${seed} ${s.board} ${G.n}-handed, pot ${f2(s.P0 / BB)}bb, stacks behind ${f2(s.eff / BB)}bb, line: ${s.line} (${pct(lineShare)} of the opponent's range takes it in the exact solve): exact ${s.nodes} nodes, ${s.iters} iterations, ${pct(s.refExpl)} pot, ${(s.refMs / 1000).toFixed(1)} s, ${s.memoryMB} MB; Street CFR reports ${pct(median(streetExpl))} pot (converged ${pct(median(convExpl))}); ${rowsOut.length} hands: worst option EV ${f3(wA)}bb (converged ${f3(wC)}bb)${nRe ? `; Street CFR re-rooted for ${nRe} hands` : ''} [${lap()}]`);
      console.log('      hand   option app/converged/deep/exact EV (bb) ...   best option app/deep/exact, what the app\'s and the deep grade\'s best cost in the exact solve');
      for (const r of rowsOut) console.log(`      ${r.hand}${r.hero ? '*' : ' '} ${r.opts.map((o, i) => `${o} ${f2(r.app[i])}/${f2(r.conv[i])}/${r.deep ? f2(r.deep[i]) : '-'}/${f2(r.ref[i])}`).join('  ')}   best ${r.opts[r.app.indexOf(Math.max(...r.app))]}/${r.deep ? r.opts[r.deep.indexOf(Math.max(...r.deep))] : '-'}/${r.opts[r.ref.indexOf(Math.max(...r.ref))]}, cost ${pct(r.lossApp)}/${r.deep ? pct(r.lossDeep) : '-'}`);
    }
    const SA = summarize('Street CFR at the app\'s budget (the quick grade) against the exact solve', CA);
    const SC = summarize('Street CFR converged against the exact solve', CC);
    const SDT = summarize('the deep grade (exact turn solve to 0.2% pot, in the background) against the exact solve', CDT);
    ok(deepPath.length === spotsOut.length && deepPath.every(x => !x.fail && x.method === 'Exact turn' && x.diff < 1e-6), `5 PT.evaluate deep on each spot's own hand: the exact turn solve, the same values as the harness's (${deepPath.filter(x => !x.fail).length}/${deepPath.length}; worst ${maxOf(deepPath.map(x => x.diff)).toExponential(1)}bb)`);
    ok(CDT.length > 0 && SDT.lossPotMax <= 0.01, `5 deep turn grade: its best costs at most ${pct(SDT.lossPotMax)} pot in the exact solve (limit 1%), ≤ 1% in ${SDT.within1pct}/${SDT.hands}; played-option EV median ${f3(SDT.dPlayedMedian)}bb, max ${f3(SDT.dPlayedMax)}bb`);
    ok(spotsOut.length >= Math.ceil(N_TURN / 2), `5 exact turn solves compared on ${spotsOut.length} of ${spotsOut.length + tooSlow.length} spots (each ${pct(EXACT_TURN_KEEP)} pot or better; reached: median ${pct(median(spotsOut.map(s => s.refExpl)))}, worst ${pct(maxOf(spotsOut.map(s => s.refExpl)))}); ${tooSlow.length} left out as too slow to solve`);
    M.turn = { app: SA, converged: SC, deep: SDT, deepTrees: PT.WASM_DEEP_TREES[0], deepTarget: PT.DEEP_BUDGET.turn.target, spots: spotsOut, tooSlow, turnTree: TURN_TREE, riverTree: RIVER_TREE, exactTarget: EXACT_TURN_TARGET, exactMs: EXACT_TURN_MS, keepAt: EXACT_TURN_KEEP };
  }
}

console.log(`\n${pass} passed, ${fail} failed (${lap()})`);
for (const f of failed) console.log('  FAIL ' + f);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ pass, fail, failed, measurements: M }, null, 1));
process.exit(fail ? 1 : 0);
