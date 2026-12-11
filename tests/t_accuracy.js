/* How close the trainer's numbers are to exact values: a measurement, not a target.
   Usage: node tests/t_accuracy.js [sections: all | comma list of 1-9] [--json OUT] [--exact FILE]
          [--river-spots N (12)] [--turn-spots N (8)] [--hands N (6)] [--multiway-spots N (16)] [--drift-spots N (8)]
          [--turn-more N (4): turn spots facing a bet, and ICM turn spots, each]
          [--flop-spots N (4)] [--flop-more N (2): flop spots facing a bet] [--flop-check N (2): turn games to check the tool on]
          [--flop-max-bytes N (20e9): the most memory one exact flop solve may take] [--flop-tree small|medium|wide (small)]
          [--flop-sens N (1): flop spots solved again on the medium tree]
          [--no-cache: solve every reference, file none] [--refresh-cache: solve every reference again and file it]
          [--cache-dir DIR (tests/.refcache)]
   Reference cache: the exact turn solves of sections 5 and 8 and tools/flop_ref's runs in section 9 are filed in
   tests/.refcache (gitignored; tests/lib/refcache.js) under a hash of everything that decides them (the game as the
   solver gets it, payoffs included, the ranges, the board, the line, the target and caps), so a rerun loads them and
   recomputes only the app's side. The solver's own code is not in the key: the run reports entries made by another
   solver build, and --refresh-cache solves everything again.
   Sections:
     1 hand evaluator: every one of the 133,784,560 seven-card hands, counted by category, against the exact counts
     2 preflop all-in equities: the shipped table (eqdata.js, the exact enumeration's values stored in steps of 1/65535,
       built by tools/build_eqdata.js) against exact enumeration of every board. The exact table is made by
       solver-wasm/examples/exact_equity.rs (docs/accuracy/exact_preflop_equity.json); four matchups are enumerated
       again here, in JavaScript, as an independent check of it
     3 push/fold: the shipped solve (the table's equities, the app's 25 ms / 0.005bb stop) against a solve on exact
       equities, at 2–15bb heads-up chip EV: ranges, the EVs the grade shows, and the shipped strategy's
       exploitability in the exact game. Then games from dealt hands (MTT with antes, bubble and final-table ICM,
       cash): the app's solve against the same game solved to 1e-6bb, with the payoffs and the ICM recomputed here
     4 river: the app's River CFR grade (its 120 ms budget, WebAssembly as in the app) against a deep solve of the same
       game to 0.01% pot, for the hero's hand and hands sampled from the hero's range; and the deep grade (PT.evaluate
       with deep, what the background worker computes) against the same reference
     5 turn (cash spots, cash spots where the hero faces a bet, four-handed ICM bubbles, each also summarised apart):
       the app's Street CFR grade (100 ms; buckets and a leaf model one street deep) and the same solver run to
       convergence, against the exact turn→river solve (every river card) of the same turn tree, with a river tree of
       33%, 75% and 150% bets, 2.5x raises and all-in (two raises), solved to 0.1% pot with an 8-minute cap (a spot
       left above 0.2% pot is reported and not compared), and when a line leads to the decision, solved again from the
       decision with both ranges set to that solve's reach there, to 0.02% of its pot; and the deep grade, the app's own exact turn solve (its
       lighter river tree, 0.2% pot), against the same reference, with PT.evaluate deep checked to give its values
     6 multiway equity: on three-way flops, turns and rivers from natural deals, the lookahead's equity (per runout with
       a tie count, evaluate.js multiEquity, which replaced the product of the heads-up equities) against the exact
       equity against both ranges together; beside it, computed here, the product and the per-runout rule unpruned
     7 the preflop lookahead: in the push/fold games of section 3, its own shove EVs (kept before the solved game
       replaces them) for every hand class against the converged game's
     8 range drift: on heads-up turns, the range tracker's river-start ranges against the exact turn solve's reach on
       its two most likely lines, and the final river grade from each; the same from the ranges the app hands on (the
       final grade's exact turn solve's, B9) and from Street CFR's lines (not handed on); the handed-on ranges must
       drift at most half as much as the trackers'
     9 flop (cash spots, and cash spots where the hero faces a bet): the app's Street CFR grade (100 ms) and the same
       solver run to convergence, against an exact solve of the whole flop (every turn and river card) by
       tools/flop_ref, a developer-only tool built on postflop-solver (AGPL-3.0, never part of the app). Skipped when
       the tool is not built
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
const N_RIVER = +optArg('--river-spots', 12), N_TURN = +optArg('--turn-spots', 8), N_HANDS = +optArg('--hands', 6), N_MW = +optArg('--multiway-spots', 16), N_DRIFT = +optArg('--drift-spots', 8), N_TURN_MORE = +optArg('--turn-more', 4), N_FLOP = +optArg('--flop-spots', 4), N_FLOP_MORE = +optArg('--flop-more', 2), N_FLOP_CHECK = +optArg('--flop-check', 2), FLOP_MAX_BYTES = +optArg('--flop-max-bytes', 20e9), FLOP_TREE_NAME = optArg('--flop-tree', 'small'), N_FLOP_SENS = +optArg('--flop-sens', 1);
const NO_CACHE = args.includes('--no-cache'), REFRESH = args.includes('--refresh-cache'), CACHE_DIR = optArg('--cache-dir', path.join(__dirname, '.refcache'));
for (const fl of ['--no-cache', '--refresh-cache']) { const i = args.indexOf(fl); if (i >= 0) args.splice(i, 1); }
const SECT = args[0] && args[0] !== 'all' ? new Set(args[0].split(',')) : null;
const want = k => !SECT || SECT.has(String(k));
const ROOT = path.resolve(__dirname, '..'), PUB = path.join(ROOT, 'public'), JS = path.join(PUB, 'js');
const EXACT = exactArg || path.join(ROOT, 'docs', 'accuracy', 'exact_preflop_equity.json');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'wasm_solver'];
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
    const d = [], ad = []; let wsum = 0, wabs = 0;
    for (let i = 0; i < NCL; i++) for (let j = 0; j < NCL; j++) {
      if (i === j) continue;
      const k = i * NCL + j, e = X.eq[k], dd = PT.eqClass(i, j) - e, w = P[k];
      d.push(dd); ad.push(Math.abs(dd)); wsum += w; wabs += w * Math.abs(dd);
    }
    const steps = maxOf(ad) * 65535, over1 = ad.filter(x => x > 0.01).length, over2 = ad.filter(x => x > 0.02).length;
    console.log(`   shipped table − exact over ${ad.length.toLocaleString('en-US')} class matchups: mean |Δ| ${pts(meanOf(ad))} points (weighted by how often each matchup is dealt ${pts(wabs / wsum)}), median ${pts(median(ad))}, p95 ${pts(quant(ad, 0.95))}, max ${pts(maxOf(ad))}`);
    console.log(`   ${over1} matchups (${pct(over1 / ad.length)}) off by more than 1 point, ${over2} by more than 2; mean signed error ${pts(meanOf(d))} points`);
    // half a step from the rounding, plus the 32-bit floats the table is held in (about 1e-7)
    ok(maxOf(ad) <= 0.5 / 65535 + 1e-7, `2 the shipped table is the exact one rounded to its 1/65535 steps: worst error ${steps.toFixed(3)} of a step (rounding gives at most 0.5, the 32-bit floats it is held in add up to 0.007)`);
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
    M.equity = { matchups: ad.length, meanAbs: meanOf(ad), weightedMeanAbs: wabs / wsum, median: median(ad), p95: quant(ad, 0.95), max: maxOf(ad), over1, over2, bias: meanOf(d), maxSteps: steps, vsRandomMeanAbs: meanOf(vr), vsRandomMax: maxOf(vr),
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

/* ---------- 3 (continued) and 7: push/fold games from real hands, with antes and ICM ---------- */
/* Malmuth–Harville, written here apart from strategy.js's PT.icm: each player's share of the prizes when the chance
   of finishing next is proportional to the chips left; players with no chips share the places left after the rest
   (an even split of those prizes) */
const MH_CACHE = new Map();
function mhICM(stacks, prizes) {
  const key = stacks.join(',') + '|' + prizes.join(','); if (MH_CACHE.has(key)) return MH_CACHE.get(key);
  const n = stacks.length, eq = new Float64Array(n), zero = [...Array(n).keys()].filter(i => !(stacks[i] > 0));
  (function rec(left, place, p) {
    if (place >= prizes.length) return;
    if (!left.length) { let a = 0; for (let k = 0; k < zero.length; k++) a += prizes[place + k] || 0; for (const z of zero) eq[z] += p * a / zero.length; return; }
    let tot = 0; for (const i of left) tot += stacks[i];
    for (const i of left) { const q = p * stacks[i] / tot; eq[i] += q * prizes[place]; rec(left.filter(j => j !== i), place + 1, q); }
  })([...Array(n).keys()].filter(i => stacks[i] > 0), 0, 1);
  const out = Array.from(eq); MH_CACHE.set(key, out); return out;
}
/* the push/fold game's four outcomes (chips of the small and big blind) and each player's payoff in them: chips, or
   prize equity by mhICM; each player's value of a big blind where it folds (prize equity per chip, central
   differences), to state ICM values in big blinds as the solver does */
function pfPayoffs(g) {
  const X = Math.min(g.TS, g.TB);
  const O = { sf: [g.TS - g.cS, g.TB + g.D + g.cS], bf: [g.TS + g.D + g.cB, g.TB - g.cB], sw: [g.TS + X + g.D, g.TB - X], bw: [g.TS - X, g.TB + X + g.D] };
  if (!g.icm) return { O, S: k => O[k][0], B: k => O[k][1], mS: 1, mB: 1 };
  const I = g.icm, at = o => mhICM(I.stacks(o), I.prizes);
  const marg = (o, who, other) => {
    const d = Math.min(BB, o[who], o[other]); if (d <= 0) return 1e-12;
    const up = o.slice(), dn = o.slice(); up[who] += d; up[other] -= d; dn[who] -= d; dn[other] += d;
    const ix = who === 0 ? I.sb : I.bb; return Math.max(1e-12, (at(up)[ix] - at(dn)[ix]) / (2 * d));
  };
  const u = {}; for (const k of ['sf', 'bf', 'sw', 'bw']) u[k] = at(O[k]);
  return { O, S: k => u[k][I.sb], B: k => u[k][I.bb], mS: marg(O.sf, 0, 1), mB: marg(O.bf, 1, 0) };
}
/* a strategy pair's values in a game, from the equities eqOf(i, j): each class's shove and call value against folding
   (big blinds) and each player's gain from best-responding (big blinds per deal) */
function pfValues(g, push, call, eqOf) {
  const W = PT.pushFoldPairs(), U = pfPayoffs(g);
  const vP = new Float64Array(NCL), vC = new Float64Array(NCL), rowW = new Float64Array(NCL), colW = new Float64Array(NCL);
  let tot = 0;
  for (let i = 0; i < NCL; i++) for (let j = 0; j < NCL; j++) {
    const w = W[i * NCL + j]; if (!w) continue;
    const e = eqOf(i, j);
    vP[i] += w * (U.S('bf') - U.S('sf')) + w * (e * U.S('sw') + (1 - e) * U.S('bw') - U.S('bf')) * call[j];
    vC[j] += w * ((1 - e) * U.B('bw') + e * U.B('sw') - U.B('bf')) * push[i];
    rowW[i] += w; colW[j] += w * push[i]; tot += w;
  }
  let gS = 0, gB = 0;
  for (let i = 0; i < NCL; i++) { gS += Math.max(0, vP[i]) - push[i] * vP[i]; gB += Math.max(0, vC[i]) - call[i] * vC[i]; }
  return { expl: (gS / U.mS + gB / U.mB) / 2 / tot / BB, evPush: k => vP[k] / rowW[k] / U.mS / BB, evCall: k => (colW[k] > 0 ? vC[k] / colW[k] / U.mB / BB : 0) };
}
/* the small blind's push/fold decisions in dealt hands (everyone else folded, 15bb or less): MTT stages with antes and
   ICM, and cash without; one spot per distinct game */
function pushFoldSpots(n) {
  const kinds = [
    { label: 'MTT early, antes', o: { format: 'mtt', stage: 'early', tableSize: 9 } },
    { label: 'MTT bubble, ICM', o: { format: 'mtt', stage: 'bubble', tableSize: 9 } },
    { label: 'MTT final table, ICM', o: { format: 'mtt', stage: 'final', tableSize: 9 } },
    { label: 'cash 6-max', o: { format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false } }];
  const out = [], seen = new Set();
  for (const K of kinds) {
    let got = 0;
    for (let i = 0; i < 400 && got < n; i++) {
      const seed = (78000 + out.length * 131 + i * 0x9E3779B1) >>> 0;
      PT.seed(seed);
      const G = PT.setupSpot(Object.assign({ mode: 'random', villainType: 'reg', sit: 'pushfold', heroPos: 'SB' }, K.o));
      let g = 0; while (!G.over && g++ < 50 && !(G.toAct === G.hero && G.phase !== 'script')) if (!SP.botStep(G)) break;
      if (G.over || G.toAct !== G.hero) continue;
      const sp = PT.pushFoldSpot(G, G.hero);
      if (!sp || sp.role !== 'sb' || seen.has(sp.g.key)) continue;
      seen.add(sp.g.key); got++;
      out.push({ G, seed, sp, kind: K.label });
    }
  }
  return out;
}
let PF_SPOTS = null;
const pfSpots = () => PF_SPOTS || (PF_SPOTS = pushFoldSpots(4).map(s => Object.assign(s, { ref: PT.pushFoldSolve(s.sp.g, { maxIter: 400000, maxMs: 30000, target: 1e-6 }) })));
if (want(3)) {
  console.log('\n   push/fold in dealt hands (the small blind first in at 15bb or less): the app\'s 25 ms solve against the same game solved to 1e-6bb');
  const spots = pfSpots();
  // the ICM written here against the app's, on every ICM spot's table
  let icmD = 0, icmN = 0, selfD = 0;
  for (const s of spots) {
    const g = s.sp.g;
    if (g.icm) { const st = g.icm.stacks([g.TS, g.TB]), a = PT.icm(st, g.icm.prizes), b = mhICM(st, g.icm.prizes); icmN++; for (let i = 0; i < a.length; i++) icmD = Math.max(icmD, Math.abs(a[i] - b[i])); }
    selfD = Math.max(selfD, Math.abs(pfValues(g, s.ref.push, s.ref.call, PT.eqClass).expl - s.ref.expl));
  }
  ok(icmN > 0 && icmD < 1e-9, `3 ICM: the app's prize equities equal a separate Malmuth–Harville computation on ${icmN} tables (worst |Δ| ${icmD.toExponential(1)} of the prize pool)`);
  ok(selfD < 1e-6, `3 the payoffs written here (outcomes, ICM, marginal values) reproduce the solver's own exploitability on every game (worst |Δ| ${selfD.toExponential(1)} bb)`);
  console.log('   game                       eff bb  antes  push% app/converged  call% app/converged  classes that switch (SB / BB)  worst EV shown  app strategy exploitable  converged to');
  const rows = [];
  for (const s of spots) {
    const g = s.sp.g, app = PT.pushFoldSolve(g), ref = s.ref, eA = pfValues(g, app.push, app.call, PT.eqClass);
    const flipS = [], flipB = []; let dEV = 0, dEVname = '';
    for (let k = 0; k < NCL; k++) {
      if (Math.abs(app.push[k] - ref.push[k]) > 0.5) flipS.push(PT.className(k));
      if (Math.abs(app.call[k] - ref.call[k]) > 0.5) flipB.push(PT.className(k));
      const x = Math.abs(app.evPush(k) - ref.evPush(k)); if (x > dEV) { dEV = x; dEVname = 'push ' + PT.className(k); }
      if (ref.call[k] > 0.5 || app.call[k] > 0.5) { const y = Math.abs(app.evCall(k) - ref.evCall(k)); if (y > dEV) { dEV = y; dEVname = 'call ' + PT.className(k); } }
    }
    const r = { seed: s.seed, kind: s.kind, eff: s.sp.eff, dead: g.D / BB, icm: !!g.icm, pushApp: app.pushShare(), pushRef: ref.pushShare(), callApp: app.callShare(), callRef: ref.callShare(), flipS, flipB, maxEVdiff: dEV, maxEVat: dEVname, explApp: eA.expl, explRef: ref.expl, itersRef: ref.iters, stopRef: ref.stop, msApp: app.ms };
    rows.push(r);
    console.log(`   #${String(s.seed).padEnd(10)} ${s.kind.padEnd(21)} ${f2(r.eff).padStart(5)}  ${f2(r.dead).padStart(4)}   ${pct(r.pushApp).padStart(6)} / ${pct(r.pushRef).padStart(6)}    ${pct(r.callApp).padStart(6)} / ${pct(r.callRef).padStart(6)}    ${(flipS.join(' ') || '–').slice(0, 24).padEnd(24)} / ${(flipB.join(' ') || '–').slice(0, 24).padEnd(24)} ${f3(dEV)}bb (${dEVname})  ${f3(1000 * r.explApp)} mbb  ${f3(1000 * r.explRef)} mbb (${r.itersRef} it, ${r.stopRef})`);
  }
  console.log(`   the app's solve, exploitable in the converged game: median ${f3(1000 * median(rows.map(r => r.explApp)))} mbb per deal, worst ${f3(1000 * maxOf(rows.map(r => r.explApp)))} (ICM games: worst ${f3(1000 * maxOf(rows.filter(r => r.icm).map(r => r.explApp)))}); worst EV shown off by ${f3(maxOf(rows.map(r => r.maxEVdiff)))}bb`);
  ok(rows.length >= 12 && rows.filter(r => r.icm).length >= 6 && rows.filter(r => r.dead > 0).length >= 6, `3 push/fold games from dealt hands: ${rows.length} (${rows.filter(r => r.icm).length} ICM, ${rows.filter(r => r.dead > 0).length} with antes)`);
  M.pushfoldDealt = rows;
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
/* ---------- shared for 5, 8 and 9: the reference cache ---------- */
const { RefCache, fileHash } = require('./lib/refcache.js');
const REF_CACHE_VERSION = 1; // bump when what a cached reference holds, or how it is computed, changes
const REF = RefCache(CACHE_DIR, { read: !NO_CACHE && !REFRESH, write: !NO_CACHE });
let SOLVER_BUILD = null;
const solverBuild = () => SOLVER_BUILD || (SOLVER_BUILD = fileHash(path.join(PUB, 'pkg-st', 'solver_wasm_bg.wasm')));
/* An exact turn solve for a reference, or its filed copy: either way read back through PT.wasmTurnRestore, so a fresh
   and a cached reference go through the same code. Keyed by the game as the solver gets it (every node and payoff:
   pot, stacks, sizes, ICM), the actions' amounts, the combos and weights, the board, the line and the solve's
   settings; the solver's values are kept at the root and at the decision the line leads to. */
function exactTurn(spec) {
  const g = PT.wasmTurnGame(spec);
  const key = { v: REF_CACHE_VERSION, game: g.flat, acts: g.nodes.slice(0, g.turnNodes).map(nd => nd.acts || null), P0: spec.P0, board: spec.board,
    a: spec.combos.a, b: spec.combos.b, w0: spec.w[0], w1: spec.w[1], line: spec.tree.line || [],
    solve: { maxIter: spec.maxIter, maxMs: spec.maxMs, target: spec.target, checkEvery: spec.checkEvery, minIter: spec.minIter || 0, keepBest: spec.keepBest !== false, compressed: !!spec.compressed, iso: spec.iso !== false } };
  const r = REF.memo('turn', key, () => { const sol = PT.wasmTurn(spec), node = sol.nodeAt(spec.tree.line || []), saved = sol.save([0, node]); sol.free(); return saved; }, { build: solverBuild() });
  const sol = PT.wasmTurnRestore(spec, r.value); sol.cached = r.cached;
  return sol;
}
const cachedTag = x => x && x.cached ? ', cached' : '';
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
        const ref = at.map((j, i) => E.opts[i].kind === 'fold' ? 0 : bb[j]), refFreq = { key: at, f: at.map((j, i) => at.indexOf(j) === i ? v.freq[j] : 0) }; // an action two options share counts once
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
/* the re-rooted reference (below) is a small game (tens to a few hundred nodes) solved in seconds, so it is solved
   tighter: at 0.1% of its pot a marginal hand's EV still moved by 0.2bb, 0.7% of the pot at the decision (JcTc's call
   on #3189714203: −0.43bb, −0.30bb in a second solve at 0.1%, −0.22bb at 0.02%), too close to the deep grade's 1% check */
const EXACT_REROOT_TARGET = 0.0002;
if (want(5)) {
  console.log('\n== 5 turn: the app\'s Street CFR grade against the exact turn→river solve ==');
  if (wasmOn()) {
    const cashOpt = k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false });
    const spots = [
      ...spreadSpots(2, N_TURN, cashOpt, 73000, G => SP.nLive(G) === 2 && !G.prizes).map(x => Object.assign(x, { kind: 'cash' })),
      // the hero facing a bet, and four-handed ICM bubbles (a pay function of prize equity in both solves)
      ...spreadSpots(2, N_TURN_MORE, cashOpt, 75000, G => SP.nLive(G) === 2 && !G.prizes && PT.legal(G, G.hero).toCall > 0).map(x => Object.assign(x, { kind: 'facing a bet' })),
      ...spreadSpots(2, N_TURN_MORE, { format: 'mtt', stage: 'bubble', tableSize: 9 }, 77000, G => SP.nLive(G) === 2 && G.n === 4 && !!G.prizes).map(x => Object.assign(x, { kind: 'ICM' }))];
    const CA = [], CC = [], CDT = [], CR = [], deepPath = [], spotsOut = [], tooSlow = [];
    for (const { G, seed, kind } of spots) {
      const h = G.hero, hand0 = G.players[h].hand.slice(), E0 = PT.evaluate(G, h, {});
      if (E0.method !== 'Street CFR') { console.log(`   #${seed}: graded by ${E0.method}, skipped`); continue; }
      const sizes = E0.opts.filter(o => o.kind === 'raise').map(o => o.to);
      const spec = PT.wasmTurnSpec(G, h, 'base', sizes);
      if (!spec) { console.log(`   #${seed}: no exact turn spot, skipped`); continue; }
      spec.tree = Object.assign({}, spec.tree, TURN_TREE); spec.riverTree = Object.assign({}, RIVER_TREE);
      Object.assign(spec, { maxIter: 3000, maxMs: EXACT_TURN_MS, target: EXACT_TURN_TARGET, checkEvery: 25 });
      const sol = exactTurn(spec), node = sol.nodeAt(spec.tree.line);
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
      /* The re-rooted reference. The whole-street solve converges a decision only as well as the line to it is common:
         exploitability weighs a decision by how often it is reached. On #3964268037 (a check-raise 2.68% of the
         opponent's range takes), a hand's call EV in the whole-street solve went from −0.32bb to +1.28bb to −1.32bb as
         its target went from 0.1% to 0.02% to 0.005% of the pot, while a solve from the decision itself gave +0.07bb and
         +0.01bb at 0.1% and 0.02%. So when a line leads to the decision, the decision is solved again on its own (the
         app's re-root path, wasmTurnSpec(..., reroot)), over the same combos, with both ranges set to the whole-street
         solve's reach there: the decision's game, given the ranges an equilibrium brings to it. Its values are the
         reference; the whole-street solve's are kept as refStreet. */
      let rsol = null, rspec = null, rnv = null, rat = null, rc = null, reroot = null;
      if (spec.tree.line.length) {
        const reach = sol.reachAt(node);
        rspec = PT.wasmTurnSpec(G, h, 'base', sizes, true);
        Object.assign(rspec, { keep: spec.keep.slice(), combos: { a: spec.combos.a.slice(), b: spec.combos.b.slice() }, w: [Float64Array.from(reach[0]), Float64Array.from(reach[1])], heroIdx: spec.heroIdx });
        rspec.tree = Object.assign({}, rspec.tree, TURN_TREE); rspec.riverTree = Object.assign({}, RIVER_TREE);
        Object.assign(rspec, { maxIter: 20000, maxMs: EXACT_TURN_MS, target: EXACT_REROOT_TARGET, checkEvery: 25 });
        rsol = exactTurn(rspec); rnv = rsol.nodeValues(0); rc = [rsol.tree[0].c0, rsol.tree[0].c1]; rat = actIndex(E0.opts, rnv.acts, rspec.eff);
        reroot = { nodes: rsol.nodes, iters: rsol.iters, expl: rsol.exploitPct, ms: Math.round(rsol.ms), P0: rspec.P0, cached: rsol.cached };
        if (rsol.exploitPct > EXACT_TURN_KEEP) {
          console.log(`   #${seed}: the re-rooted solve reached only ${pct(rsol.exploitPct)} of its pot in ${(rsol.ms / 1000).toFixed(0)} s, left out`);
          tooSlow.push({ seed, nodes: rsol.nodes, iters: rsol.iters, expl: rsol.exploitPct, ms: Math.round(rsol.ms), reroot: true }); rsol.free(); sol.free(); continue;
        }
        if (rat.some(j => j < 0) || rsol.N !== N) { console.log(`   #${seed}: the re-rooted solve lacks an option or a combo (actions ${rnv.acts.map(a => a.kind + (a.to || '')).join(' ')}), skipped`); rsol.free(); sol.free(); continue; }
      }
      const hands = sampleHands(spec, seed, N_HANDS), rowsOut = [];
      let streetExpl = [], convExpl = [];
      for (const idx of hands) {
        const k = spec.keep[idx]; G.players[h].hand = [PT.CA[k], PT.CB[k]];
        const street = at.map((j, i) => E0.opts[i].kind === 'fold' ? 0 : PT.cfrToBB(spec, G, h, nv.vals[j * N + idx], ch, c));
        const streetFreq = { key: at, f: at.map((j, i) => at.indexOf(j) === i ? nv.strat[j * N + idx] : 0) }; // an action two options share counts once
        const ref = rsol ? rat.map((j, i) => E0.opts[i].kind === 'fold' ? 0 : PT.cfrToBB(rspec, G, h, rnv.vals[j * N + idx], rc[rspec.hp], rc)) : street;
        if (ref.some(x => !Number.isFinite(x)) || street.some(x => !Number.isFinite(x))) continue;
        const refFreq = rsol ? { key: rat, f: rat.map((j, i) => rat.indexOf(j) === i ? rnv.strat[j * N + idx] : 0) } : streetFreq;
        if (rsol) { const cs = compare(E0.opts, street.map((ev, i) => ({ ev, freq: streetFreq.f[i] })), ref, refFreq, E0.pot); cs.hand = handStr(k); cs.kind = kind; CR.push(cs); }
        const Ea = PT.evaluate(G, h, {}), Ec = PT.evaluate(G, h, { budget: { maxMs: 1e9, maxIter: 4000, target: 0.0005, minIter: 0 } });
        if (Ea.method !== 'Street CFR' || Ec.method !== 'Street CFR') continue;
        const a = compare(Ea.opts, Ea.res.base, ref, refFreq, Ea.pot), cc = compare(Ec.opts, Ec.res.base, ref, refFreq, Ec.pot);
        a.hand = cc.hand = handStr(k); a.hero = cc.hero = idx === spec.heroIdx; a.kind = cc.kind = kind;
        CA.push(a); CC.push(cc); streetExpl.push(Ea.expl); convExpl.push(Ec.expl);
        rowsOut.push({ hand: a.hand, hero: a.hero, opts: Ea.opts.map(optName), ref, refStreet: rsol ? street : null, app: a.app, conv: cc.app, dEVapp: a.dEV, dEVconv: cc.dEV, dPlayedApp: a.dPlayed, dPlayedConv: cc.dPlayed, freqRef: refFreq.f, lossApp: a.lossPot, lossConv: cc.lossPot, agreeApp: a.agree, agreeConv: cc.agree, appExpl: Ea.expl, convExpl: Ec.expl, tvApp: a.tv, tvConv: cc.tv,
          rerootApp: !!Ea.cfr.rerooted, rerootConv: !!Ec.cfr.rerooted });
        rowsOut[rowsOut.length - 1].k = k; rowsOut[rowsOut.length - 1].refFreq = refFreq;
      }
      restoreHand(G, h, hand0);
      const s = { seed, kind, line: spec.tree.line.map(x => x.kind + (x.to ? x.to : '')).join(' ') || 'first to act', lineShare, board: G.board.map(PT.cardStr).join(''), tableSize: G.n, P0: spec.P0, eff: spec.eff, nodes: sol.nodes, N, iters: sol.iters, refExpl: sol.exploitPct, refMs: Math.round(sol.ms), memoryMB: Math.round(sol.memory / 1048576), refCached: sol.cached, reroot, hands: rowsOut };
      sol.free(); if (rsol) rsol.free();
      /* The deep grade: the app's exact turn solve (the deep tree the app takes, DEEP_BUDGET.turn's target and stall stop, no clock),
         read for the same hands from one solve; and PT.evaluate with deep on the hero's own hand, which must give the
         same values (the app's path to that solve) */
      // the deep tree the app takes for this spot (PT.wasmDeepTree: the first that fits DEEP_BUDGET's memory and its own cap)
      const DB = PT.DEEP_BUDGET.turn, pick = PT.wasmDeepTree(PT.wasmTurnSpec(G, h, 'base', sizes), DB.maxBytes);
      if (pick.fail) throw new Error(`#${seed}: no deep tree fits (${pick.fail})`);
      const DT = pick.tree, wspec = pick.spec, STALL = { stall: PT.WASM_PACE.stall, stallBelow: 2 * DB.target };
      Object.assign(wspec, { maxIter: DB.maxIter, maxMs: 1e9, target: DB.target, checkEvery: 25 }, STALL);
      const wsol = PT.wasmTurn(wspec), wnode = wsol.nodeAt(wspec.tree.line);
      /* as the app's turnDecision: at a line under DB.resolveShare of the opponent's range (and above the re-root
         threshold), the decision solved again from the deep solve's reach there, used if it converges (no clock here) */
      let dspec = wspec, dsol = wsol, dnode = wnode, resolved = null;
      {
        const r = wsol.reachAt(wnode), w0 = wspec.w[1 - wspec.hp];
        let a = 0, t = 0; for (let i = 0; i < wsol.N; i++) { a += r[1 - wspec.hp][i]; t += w0[i]; }
        const dShare = t > 0 ? a / t : 0;
        if (wnode > 0 && dShare > PT.REROOT_SHARE && dShare < DB.resolveShare && wsol.exploitPct <= DB.keep) {
          const rs = PT.wasmTurnSpec(G, h, 'base', sizes, true);
          Object.assign(rs, { keep: wspec.keep.slice(), combos: { a: wspec.combos.a.slice(), b: wspec.combos.b.slice() }, w: [Float64Array.from(r[0]), Float64Array.from(r[1])], heroIdx: wspec.heroIdx });
          rs.tree = Object.assign({}, rs.tree, DT.turn); rs.riverTree = Object.assign({}, DT.river); rs.compressed = !!DT.compressed;
          Object.assign(rs, { maxIter: DB.maxIter, maxMs: 1e9, target: DB.target, checkEvery: 25 }, STALL);
          const rsl = PT.wasmTurn(rs), ra = rsl.nodeValues(0).acts, wa = wsol.nodeValues(wnode).acts;
          const covers = wa.every(x => ra.some(y => (x.kind === 'bet' || x.kind === 'raise') && (y.kind === 'bet' || y.kind === 'raise') ? Math.round(x.to) === y.to : x.kind === y.kind));
          resolved = { share: dShare, used: rsl.exploitPct <= DB.keep && covers, iters: rsl.iters, expl: rsl.exploitPct, ms: Math.round(rsl.ms), nodes: rsl.nodes };
          if (resolved.used) { dspec = rs; dsol = rsl; dnode = 0; } else rsl.free();
        }
      }
      const dnv = dsol.nodeValues(dnode), dnd = dsol.tree[dnode], dc = [dnd.c0, dnd.c1], dat = actIndex(E0.opts, dnv.acts, dspec.eff);
      const deepRow = idx => dat.map((j, i) => ({ ev: E0.opts[i].kind === 'fold' ? 0 : PT.cfrToBB(dspec, G, h, dnv.vals[j * dsol.N + idx], dc[dspec.hp], dc), freq: dnv.strat[j * dsol.N + idx] }));
      for (const r of rowsOut) {
        const idx = dspec.keep.indexOf(r.k); if (idx < 0) continue;
        G.players[h].hand = [PT.CA[r.k], PT.CB[r.k]];
        const cd = compare(E0.opts, deepRow(idx), r.ref, r.refFreq, E0.pot);
        cd.kind = kind; CDT.push(cd); r.deep = cd.app; r.dEVdeep = cd.dEV; r.dPlayedDeep = cd.dPlayed; r.lossDeep = cd.lossPot; r.agreeDeep = cd.agree;
      }
      restoreHand(G, h, hand0);
      const heroRow = deepRow(dspec.heroIdx);
      s.deep = { trees: DT.name, nodes: wsol.nodes, iters: wsol.iters, expl: wsol.exploitPct, ms: Math.round(wsol.ms), memoryMB: Math.round(wsol.memory / 1048576), resolved };
      wsol.free(); if (dsol !== wsol) dsol.free();
      const Ed = PT.evaluate(G, h, { deep: true, budget: { maxMs: 1e9, resolveMs: 1e9 } });
      const appDiff = Ed.fail ? Infinity : Ed.opts.reduce((m, o, i) => Math.max(m, Math.abs(Ed.res.base[i].ev - heroRow[i].ev)), 0);
      deepPath.push({ seed, fail: Ed.fail || null, method: Ed.method, diff: appDiff, rerooted: !Ed.fail && !!Ed.cfr.rerooted });
      s.deep.appPath = { fail: Ed.fail || null, maxDiff: appDiff };
      for (const r of rowsOut) { delete r.k; delete r.refFreq; }
      console.log(`   #${seed} deep grade: ${s.deep.trees} tree, ${s.deep.nodes} nodes, ${s.deep.iters} iterations, ${pct(s.deep.expl)} pot, ${(s.deep.ms / 1000).toFixed(1)} s, ${s.deep.memoryMB} MB${resolved ? ` (line share ${pct(resolved.share)}: re-solved from the decision, ${resolved.nodes} nodes, ${resolved.iters} iterations, ${pct(resolved.expl)} of its pot, ${(resolved.ms / 1000).toFixed(1)} s, ${resolved.used ? 'used' : 'not used'})` : ''}; worst option EV ${f3(rowsOut.reduce((m, r) => Math.max(m, r.dEVdeep || 0), 0))}bb; PT.evaluate deep on the hero's hand ${Ed.fail ? 'FAILED: ' + Ed.fail : `${Ed.method}, within ${appDiff.toExponential(1)}bb of the same solve`}`);
      spotsOut.push(s);
      const wA = rowsOut.reduce((m, r) => Math.max(m, r.dEVapp), 0), wC = rowsOut.reduce((m, r) => Math.max(m, r.dEVconv), 0), nRe = rowsOut.filter(r => r.rerootApp || r.rerootConv).length;
      console.log(`   #${seed} ${s.board} ${G.n}-handed, pot ${f2(s.P0 / BB)}bb, stacks behind ${f2(s.eff / BB)}bb, line: ${s.line} (${pct(lineShare)} of the opponent's range takes it in the exact solve): exact ${s.nodes} nodes, ${s.iters} iterations, ${pct(s.refExpl)} pot, ${(s.refMs / 1000).toFixed(1)} s, ${s.memoryMB} MB${s.refCached ? ', cached' : ''}${s.reroot ? ` (re-rooted at the decision: ${s.reroot.nodes} nodes, ${s.reroot.iters} iterations, ${pct(s.reroot.expl)} of its ${f2(s.reroot.P0 / BB)}bb pot, ${(s.reroot.ms / 1000).toFixed(1)} s${cachedTag(s.reroot)})` : ''}; Street CFR reports ${pct(median(streetExpl))} pot (converged ${pct(median(convExpl))}); ${rowsOut.length} hands: worst option EV ${f3(wA)}bb (converged ${f3(wC)}bb)${nRe ? `; Street CFR re-rooted for ${nRe} hands` : ''} [${lap()}]`);
      console.log(`      hand   option app/converged/deep/exact EV (bb)${s.reroot ? ' [the whole-street solve\'s value]' : ''} ...   best option app/deep/exact, what the app's and the deep grade's best cost in the exact solve`);
      for (const r of rowsOut) console.log(`      ${r.hand}${r.hero ? '*' : ' '} ${r.opts.map((o, i) => `${o} ${f2(r.app[i])}/${f2(r.conv[i])}/${r.deep ? f2(r.deep[i]) : '-'}/${f2(r.ref[i])}${r.refStreet ? ` [${f2(r.refStreet[i])}]` : ''}`).join('  ')}   best ${r.opts[r.app.indexOf(Math.max(...r.app))]}/${r.deep ? r.opts[r.deep.indexOf(Math.max(...r.deep))] : '-'}/${r.opts[r.ref.indexOf(Math.max(...r.ref))]}, cost ${pct(r.lossApp)}/${r.deep ? pct(r.lossDeep) : '-'}`);
    }
    const SA = summarize('Street CFR at the app\'s budget (the quick grade) against the exact solve', CA);
    const SC = summarize('Street CFR converged against the exact solve', CC);
    const SDT = summarize('the deep grade (exact turn solve to 0.2% pot, in the background) against the exact solve', CDT);
    const SR = CR.length ? summarize('the whole-street solve\'s values at a line\'s decision against the re-rooted reference (how far from converged the whole-street solve is there)', CR) : null;
    const byKind = {};
    for (const kd of ['cash', 'facing a bet', 'ICM']) {
      if (!CA.some(c => c.kind === kd)) continue;
      byKind[kd] = { app: summarize(`${kd}: the quick grade`, CA.filter(c => c.kind === kd)), deep: CDT.some(c => c.kind === kd) ? summarize(`${kd}: the deep grade`, CDT.filter(c => c.kind === kd)) : null };
    }
    ok(deepPath.length === spotsOut.length && deepPath.every(x => !x.fail && x.method === 'Exact turn' && x.diff < 1e-6), `5 PT.evaluate deep on each spot's own hand: the exact turn solve, the same values as the harness's (${deepPath.filter(x => !x.fail).length}/${deepPath.length}; worst ${maxOf(deepPath.map(x => x.diff)).toExponential(1)}bb)`);
    ok(CDT.length > 0 && SDT.lossPotMax <= 0.01, `5 deep turn grade: its best costs at most ${pct(SDT.lossPotMax)} pot in the exact solve (limit 1%), ≤ 1% in ${SDT.within1pct}/${SDT.hands}; played-option EV median ${f3(SDT.dPlayedMedian)}bb, max ${f3(SDT.dPlayedMax)}bb`);
    ok(spotsOut.length >= Math.ceil(N_TURN / 2), `5 exact turn solves compared on ${spotsOut.length} of ${spotsOut.length + tooSlow.length} spots (each ${pct(EXACT_TURN_KEEP)} pot or better; reached: median ${pct(median(spotsOut.map(s => s.refExpl)))}, worst ${pct(maxOf(spotsOut.map(s => s.refExpl)))}); ${tooSlow.length} left out as too slow to solve`);
    M.turn = { app: SA, converged: SC, deep: SDT, byKind, wholeStreetVsReroot: SR, deepTrees: PT.WASM_DEEP_TREES, deepTarget: PT.DEEP_BUDGET.turn.target, spots: spotsOut, tooSlow, turnTree: TURN_TREE, riverTree: RIVER_TREE, exactTarget: EXACT_TURN_TARGET, rerootTarget: EXACT_REROOT_TARGET, exactMs: EXACT_TURN_MS, keepAt: EXACT_TURN_KEEP };
  }
}

/* ---------- 6. multiway equity ---------- */
/* The hero's all-in equity against two opponents' ranges together, exactly: every runout, and every pair of opponent
   hands that share no card with each other, the hero, the board or the runout (counted by inclusion–exclusion over
   the cards two hands share, so the work per runout is linear in the combos), a tie split among the tied players.
   Alongside, from the same per-runout counts: the product of the two heads-up equities (the lookahead's rule before B8) and
   the per-runout product with a tie count (each runout's win and tie chances against each opponent kept apart, the
   pot split 1/(m+1) when tying m opponents). */
const SHARE3 = [1, 0.5, 0, 0.5, 1 / 3, 0, 0, 0, 0]; // [c1 * 3 + c2], c = 0 hero wins, 1 ties, 2 loses against that hand
function multiwayEquity(hero, board, w1, w2) {
  const dead = new Uint8Array(52); dead[hero[0]] = dead[hero[1]] = 1; for (const c of board) dead[c] = 1;
  const deck = []; for (let c = 0; c < 52; c++) if (!dead[c]) deck.push(c);
  const runs = board.length === 5 ? [[]] : board.length === 4 ? deck.map(c => [c]) : [];
  if (board.length === 3) for (let i = 0; i < deck.length; i++) for (let j = i + 1; j < deck.length; j++) runs.push([deck[i], deck[j]]);
  const live = []; for (let k = 0; k < PT.NC; k++) if (!dead[PT.CA[k]] && !dead[PT.CB[k]] && (w1[k] > 0 || w2[k] > 0)) live.push(k);
  const A1 = new Float64Array(3), A2 = new Float64Array(3), B1 = new Float64Array(52 * 3), B2 = new Float64Array(52 * 3), S = new Float64Array(3), cat = new Int8Array(PT.NC);
  let num = 0, den = 0, hu1n = 0, hu1d = 0, hu2n = 0, hu2d = 0, dpSum = 0, dpN = 0;
  for (const r of runs) {
    const B = board.concat(r), hs = PT.eval2b(hero[0], hero[1], B);
    A1.fill(0); A2.fill(0); B1.fill(0); B2.fill(0); S.fill(0);
    for (const k of live) {
      const a = PT.CA[k], b = PT.CB[k];
      if (r.includes(a) || r.includes(b)) { cat[k] = -1; continue; }
      const s = PT.eval2b(a, b, B), c = s < hs ? 0 : s === hs ? 1 : 2; cat[k] = c;
      const x = w1[k], y = w2[k];
      A1[c] += x; A2[c] += y; B1[a * 3 + c] += x; B1[b * 3 + c] += x; B2[a * 3 + c] += y; B2[b * 3 + c] += y; S[c] += x * y;
    }
    // pairs of hands: all, minus those sharing a card (each card's pairs), plus identical hands (counted under both cards)
    let n = 0, d = 0;
    for (let c1 = 0; c1 < 3; c1++) for (let c2 = 0; c2 < 3; c2++) { const f = SHARE3[c1 * 3 + c2]; n += f * A1[c1] * A2[c2]; d += A1[c1] * A2[c2]; }
    for (const card of deck) {
      if (r.includes(card)) continue;
      for (let c1 = 0; c1 < 3; c1++) { const x = B1[card * 3 + c1]; if (!x) continue; for (let c2 = 0; c2 < 3; c2++) { const y = B2[card * 3 + c2]; n -= SHARE3[c1 * 3 + c2] * x * y; d -= x * y; } }
    }
    for (let c = 0; c < 3; c++) { n += SHARE3[c * 4] * S[c]; d += S[c]; }
    num += n; den += d;
    const t1 = A1[0] + A1[1] + A1[2], t2 = A2[0] + A2[1] + A2[2];
    hu1n += A1[0] + A1[1] / 2; hu1d += t1; hu2n += A2[0] + A2[1] / 2; hu2d += t2;
    if (t1 > 0 && t2 > 0) {
      const W1 = A1[0] / t1, T1 = A1[1] / t1, W2 = A2[0] / t2, T2 = A2[1] / t2;
      dpSum += W1 * W2 + (W1 * T2 + T1 * W2) / 2 + T1 * T2 / 3; dpN++;
    }
  }
  return { exact: num / den, product: (hu1n / hu1d) * (hu2n / hu2d), perRunout: dpSum / dpN, runouts: runs.length };
}
if (want(6)) {
  console.log('\n== 6 multiway equity: the lookahead\'s three-way equity against the exact one ==');
  const STREET = ['preflop', 'flop', 'turn', 'river'], out = {};
  // the enumeration, checked against a brute-force count with one hand in each opponent's range
  {
    const hero = PT.parseCards('AsAh'), board = PT.parseCards('Kd7c2s'), w1 = new Float64Array(PT.NC), w2 = new Float64Array(PT.NC);
    const kOf = t => { const [a, b] = PT.parseCards(t); return PT.CIDX[a * 52 + b]; }, k1 = kOf('KhQh'), k2 = kOf('JcTc');
    w1[k1] = 1; w2[k2] = 1;
    const r = multiwayEquity(hero, board, w1, w2);
    let win = 0, tot = 0; // brute force over the 990 turn-river pairs left once both opponents' cards are out
    const used = new Set([...hero, ...board, PT.CA[k1], PT.CB[k1], PT.CA[k2], PT.CB[k2]]), rest = []; for (let c = 0; c < 52; c++) if (!used.has(c)) rest.push(c);
    for (let i = 0; i < rest.length; i++) for (let j = i + 1; j < rest.length; j++) {
      const B = board.concat([rest[i], rest[j]]), h = PT.eval2b(hero[0], hero[1], B), s1 = PT.eval2b(PT.CA[k1], PT.CB[k1], B), s2 = PT.eval2b(PT.CA[k2], PT.CB[k2], B);
      tot++; if (h >= s1 && h >= s2) win += 1 / (1 + (h === s1) + (h === s2));
    }
    ok(Math.abs(r.exact - win / tot) < 1e-12, `6 the three-way enumeration against a brute-force count on AsAh vs KhQh vs JcTc on Kd7c2s: ${pct(r.exact)} and ${pct(win / tot)}`);
  }
  for (const street of [1, 2, 3]) {
    const rows = [];
    for (let i = 0; i < N_MW * 60 && rows.length < N_MW; i++) {
      const seed = (76000 + street * 7919 + i * 0x9E3779B1) >>> 0;
      const G = SP.naturalAt(street, seed, { format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false, villainType: i % 2 ? 'mix' : 'station' });
      if (!G || SP.nLive(G) !== 3) continue;
      const E = PT.evaluate(G, G.hero, {});
      if (E.method !== 'Lookahead') continue;
      const opp = G.players.map((p, j) => j).filter(j => j !== G.hero && !G.players[j].folded), hero = G.players[G.hero].hand;
      const t = Date.now(), r = multiwayEquity(hero, G.board, G.trk.base[opp[0]], G.trk.base[opp[1]]);
      rows.push({ seed, hand: hero.map(PT.cardStr).join(''), board: G.board.map(PT.cardStr).join(''), app: E.eqNow, exact: r.exact, product: r.product, perRunout: r.perRunout, ms: Date.now() - t });
    }
    const dApp = rows.map(r => r.app - r.exact), dProd = rows.map(r => r.product - r.exact), dRun = rows.map(r => r.perRunout - r.exact), dAR = rows.map(r => r.app - r.perRunout);
    const abs = xs => xs.map(Math.abs);
    console.log(`   ${STREET[street]}: ${rows.length} three-way spots (balanced ranges), error in equity points: app mean |Δ| ${pts(meanOf(abs(dApp)))}, max ${pts(maxOf(abs(dApp)))}, mean signed ${pts(meanOf(dApp))}; the same product unpruned mean |Δ| ${pts(meanOf(abs(dProd)))}, max ${pts(maxOf(abs(dProd)))}; per-runout with tie count mean |Δ| ${pts(meanOf(abs(dRun)))}, max ${pts(maxOf(abs(dRun)))}; the app against the per-runout rule unpruned: mean |Δ| ${pts(meanOf(abs(dAR)))}, max ${pts(maxOf(abs(dAR)))}`);
    const worst = rows.slice().sort((a, b) => Math.abs(b.app - b.exact) - Math.abs(a.app - a.exact)).slice(0, 3);
    for (const r of worst) console.log(`      #${r.seed} ${r.hand} on ${r.board}: app ${pct(r.app)}, exact ${pct(r.exact)}, product ${pct(r.product)}, per-runout ${pct(r.perRunout)} (${r.ms} ms)`);
    out[STREET[street]] = { spots: rows.length, appMeanAbs: meanOf(abs(dApp)), appMax: maxOf(abs(dApp)), appBias: meanOf(dApp), productMeanAbs: meanOf(abs(dProd)), productMax: maxOf(abs(dProd)), perRunoutMeanAbs: meanOf(abs(dRun)), perRunoutMax: maxOf(abs(dRun)), appVsRunoutMeanAbs: meanOf(abs(dAR)), appVsRunoutMax: maxOf(abs(dAR)), rows };
  }
  /* B8: the lookahead computes the per-runout rule itself, from ranges pruned below 0.2% of their top weight and, on
     the flop, a sample of the runouts; against the same rule unpruned and over every runout it should be off by at
     most half a point on average */
  ok(Object.values(out).every(s => s.appVsRunoutMeanAbs <= 0.005), `6 the lookahead's equity follows the per-runout rule: mean |Δ| ${Object.entries(out).map(([k, s]) => k + ' ' + pts(s.appVsRunoutMeanAbs)).join(', ')} points (limit 0.5); against the exact equity ${Object.entries(out).map(([k, s]) => k + ' ' + pts(s.appMeanAbs)).join(', ')}`);
  ok(Object.values(out).every(s => s.spots >= Math.ceil(N_MW / 2)), `6 three-way spots found on every street (${Object.entries(out).map(([k, s]) => k + ' ' + s.spots).join(', ')})`);
  M.multiway = out;
}

/* ---------- 7. the preflop lookahead against solved push/fold ---------- */
/* The lookahead (rPre's heuristic range read) grades every preflop decision the solved charts do not cover: all of
   6-max and full-ring preflop above 15bb. Its accuracy cannot be measured there, but in the push/fold zone the same
   lookahead runs first and its shove and fold rows are kept (E.pfLook) before the solved game replaces them. For
   every hand class in each dealt spot: the lookahead's shove EV against the converged game's, and what following
   the lookahead (shove when its shove EV is above 0) costs there. */
if (want(7)) {
  console.log('\n== 7 the preflop lookahead\'s shove EVs against the solved push/fold game ==');
  const spots = pfSpots(), rows = [];
  for (const s of spots) {
    const G = s.G, h = G.hero, hand0 = G.players[h].hand.slice(), ref = s.ref;
    let agreeW = 0, totW = 0, lossW = 0, pushL = 0; const dEV = [], worst = [];
    for (let k = 0; k < NCL; k++) {
      const combo = PT.CLASS_COMBOS[k][0]; G.players[h].hand = [PT.CA[combo], PT.CB[combo]];
      const E = PT.evaluate(G, h, {});
      if (!E.pfLook || !E.pfLook.allin) continue;
      const look = E.pfLook.allin.ev, exact = ref.evPush(k), w = PT.classSize(k);
      const shoveL = look > 0, shoveR = exact > 0, loss = shoveL === shoveR ? 0 : Math.abs(exact);
      totW += w; if (shoveL === shoveR) agreeW += w; lossW += w * loss; if (shoveL) pushL += w;
      dEV.push(Math.abs(look - exact)); worst.push([Math.abs(look - exact), PT.className(k), look, exact]);
    }
    restoreHand(G, h, hand0);
    worst.sort((a, b) => b[0] - a[0]);
    const r = { seed: s.seed, kind: s.kind, eff: s.sp.eff, icm: !!s.sp.g.icm, classes: dEV.length, agree: agreeW / totW, lossPerHand: lossW / totW, pushLook: pushL / totW, pushRef: ref.pushShare(), dEVmedian: median(dEV), dEVmax: maxOf(dEV), worst: worst.slice(0, 3).map(([d, c, a, b]) => ({ hand: c, look: a, exact: b })) };
    rows.push(r);
    console.log(`   #${String(s.seed).padEnd(10)} ${s.kind.padEnd(21)} ${f2(r.eff).padStart(5)}bb: shoves ${pct(r.pushLook)} of hands (solved ${pct(r.pushRef)}), same shove/fold choice for ${pct(r.agree)} of hands, following it costs ${f3(r.lossPerHand)}bb per hand; shove EV off by median ${f2(r.dEVmedian)}bb, worst ${f2(r.dEVmax)}bb (${r.worst.map(x => `${x.hand} ${f2(x.look)}/${f2(x.exact)}`).join(', ')})`);
  }
  console.log(`   over ${rows.length} spots: same choice for ${pct(meanOf(rows.map(r => r.agree)))} of hands on average (worst spot ${pct(Math.min(...rows.map(r => r.agree)))}), cost of following the lookahead ${f3(meanOf(rows.map(r => r.lossPerHand)))}bb per hand on average (worst ${f3(maxOf(rows.map(r => r.lossPerHand)))}), shove EV off by a median ${f2(median(rows.map(r => r.dEVmedian)))}bb`);
  ok(rows.length >= 12 && rows.every(r => r.classes === NCL), `7 the lookahead's own shove rows read for all 169 classes in ${rows.length} spots`);
  M.preflopLookahead = rows;
}

/* ---------- 8. range drift: the tracker's river ranges against the exact turn solve's ---------- */
/* The river grade solves from the ranges the range tracker holds as the river starts. The tracker narrows each range
   action by action with the heuristic policy (policyFor), not with an equilibrium. Here, on heads-up turns where the
   hero is out of position: the exact turn solve (the deep grade's trees and target, from the same turn-start ranges),
   its two most likely lines to the river from the hero's decision, replayed in the game; then each player's river-start
   range from the tracker against the solve's reach (total variation, the hero's river equity), and the hero's final
   river grade from the tracker's ranges against the same grade from the solve's. */
function rangeTV(a, b, dead) {
  let sa = 0, sb = 0;
  for (let k = 0; k < PT.NC; k++) if (!dead[PT.CA[k]] && !dead[PT.CB[k]]) { sa += a[k]; sb += b[k]; }
  if (!(sa > 0) || !(sb > 0)) return NaN;
  let tv = 0; for (let k = 0; k < PT.NC; k++) if (!dead[PT.CA[k]] && !dead[PT.CB[k]]) tv += Math.abs(a[k] / sa - b[k] / sb);
  return tv / 2;
}
function riverEq(hero, board, w) {
  const hs = PT.eval2b(hero[0], hero[1], board), dead = new Uint8Array(52); dead[hero[0]] = dead[hero[1]] = 1; for (const c of board) dead[c] = 1;
  let s = 0, t = 0;
  for (let k = 0; k < PT.NC; k++) { if (!w[k] || dead[PT.CA[k]] || dead[PT.CB[k]]) continue; const x = PT.eval2b(PT.CA[k], PT.CB[k], board); s += w[k] * (hs > x ? 1 : hs === x ? 0.5 : 0); t += w[k]; }
  return t > 0 ? s / t : NaN;
}
/* the turn solve section 8 takes the river's ranges from: the street solver's turn tree, a 75% bet and all-in on the
   river, 32-bit storage, to 0.2% of the pot (the deep grade's 'full' tree and target until Phase 3), fixed here so the
   measurement does not move when the app's deep trees do */
const DRIFT_TREE = { turn: { bets: [0.33, 0.75, 1.5], raises: [2.5], allIn: true, maxRaises: 3 }, river: { bets: [0.75], raises: [], allIn: true, maxRaises: 2 } };
if (want(8)) {
  console.log('\n== 8 range drift: the range tracker\'s river ranges against the exact turn solve\'s ==');
  if (wasmOn()) {
    const spots = spreadSpots(2, N_DRIFT, k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false }), 74000,
      G => SP.nLive(G) === 2 && !G.prizes && G.streetStart && G.streetStart.oop === G.hero);
    const rows = [];
    for (const { G, seed } of spots) {
      const h = G.hero, opp = G.streetStart.ip, E0 = PT.evaluate(G, h, {});
      if (E0.method !== 'Street CFR') { console.log(`   #${seed}: graded by ${E0.method}, skipped`); continue; }
      /* the app's final turn grade at this decision (its default budget, single-threaded here), with the ranges it hands
         on to the river (E.handoff, game.js offerHandoff); and Street CFR's lines from the quick grade's solve, which the
         app does not hand on (built here as evaluate.js would, to measure them) */
      const tD = Date.now(), Ed = PT.evaluate(G, h, { deep: true }), msD = Date.now() - tD;
      const Dq = PT.streetDecision(G, h, 'base', E0.opts.filter(o => o.kind === 'raise').map(o => o.to), {}), Hq = Dq ? PT.handoffOf(G, h, Dq.spec, PT.streetLines(Dq), 'Street CFR') : null;
      console.log(`   #${seed}: Street CFR's lines to the river (${Hq ? Hq.lines.length : 'none'}, not handed on); the final grade (${Ed.method === 'Exact turn' ? `Exact turn, ${Ed.cfr.trees} tree, ${(msD / 1000).toFixed(1)} s, hands on ${Ed.handoff ? Ed.handoff.lines.length + ' lines' : 'none'}` : 'no exact turn: ' + (Ed.fail || Ed.deepFail || Ed.method)})`);
      const sizes = E0.opts.filter(o => o.kind === 'raise').map(o => o.to), DT = DRIFT_TREE;
      const spec = PT.wasmTurnSpec(G, h, 'base', sizes);
      if (!spec) { console.log(`   #${seed}: no exact turn spot, skipped`); continue; }
      spec.tree = Object.assign({}, spec.tree, DT.turn); spec.riverTree = Object.assign({}, DT.river);
      Object.assign(spec, { maxIter: 3000, maxMs: 1e9, target: 0.002, checkEvery: 25 });
      const sol = exactTurn(spec), start = sol.nodeAt(spec.tree.line), N = sol.N, seatOf = q => q === spec.hp ? h : opp;
      if (start < 0) { sol.free(); continue; }
      // the lines from the hero's decision to a dealt river card, with how much of each range takes them
      const lines = [];
      (function walk(id, path) {
        const nd = sol.tree[id];
        if (nd.type === 3) {
          const r = sol.reachAt(id); let m0 = 0, m1 = 0, w0 = 0, w1 = 0;
          for (let i = 0; i < N; i++) { m0 += r[0][i]; m1 += r[1][i]; w0 += spec.w[0][i]; w1 += spec.w[1][i]; }
          lines.push({ id, path, p: (m0 / w0) * (m1 / w1), reach: r });
          return;
        }
        if (nd.type !== 0) return;
        nd.acts.forEach((a, j) => walk(nd.kids[j], path.concat([{ q: nd.p, a }])));
      })(start, []);
      lines.sort((a, b) => b.p - a.p);
      for (const L of lines.slice(0, 2)) {
        const Gc = structuredClone(G);
        for (const { q, a } of L.path) PT.act(Gc, seatOf(q), a.kind === 'bet' ? 'raise' : a.kind, a.to || 0);
        const name = L.path.map(({ a }) => a.kind + (a.to ? ' ' + (a.to / BB).toFixed(1) : '')).join(', ');
        if (Gc.over || Gc.street !== 3 || Gc.toAct !== h || !Gc.riverStart) { console.log(`   #${seed} ${name}: the hero does not act first on the river, skipped`); continue; }
        const board = Gc.board.slice(), rc = board[4];
        // the solve's reach at the river start, per combo of the whole deck, hands holding the river card removed
        const ex = [new Float32Array(PT.NC), new Float32Array(PT.NC)];
        for (let q = 0; q < 2; q++) {
          let mx = 0; for (let i = 0; i < N; i++) mx = Math.max(mx, L.reach[q][i]);
          for (let i = 0; i < N; i++) { const k = spec.keep[i]; if (PT.CA[k] !== rc && PT.CB[k] !== rc) ex[q][k] = mx > 0 ? L.reach[q][i] / mx : 0; }
        }
        const exHero = ex[spec.hp], exOpp = ex[1 - spec.hp], RS = Gc.riverStart, trHero = RS.base[0], trOpp = RS.base[1]; // RS: [oop, ip]; the hero is oop
        const deadB = new Uint8Array(52); for (const c of board) deadB[c] = 1;
        const deadH = deadB.slice(); for (const c of Gc.players[h].hand) deadH[c] = 1;
        const tvHero = rangeTV(trHero, exHero, deadB), tvOpp = rangeTV(trOpp, exOpp, deadH);
        const hero = Gc.players[h].hand, eqTr = riverEq(hero, board, trOpp), eqEx = riverEq(hero, board, exOpp);
        // the hero's final river grade, from the tracker's ranges and from the solve's
        const Et = PT.evaluate(Gc, h, { deep: true, budget: { maxMs: 1e9, lockMs: 1e9 } });
        const Gx = structuredClone(Gc);
        Gx.riverStart.base = [Float32Array.from(exHero), Float32Array.from(exOpp)];
        Gx.trk.base[h] = Float32Array.from(exHero); Gx.trk.base[opp] = Float32Array.from(exOpp);
        const Ex = PT.evaluate(Gx, h, { deep: true, budget: { maxMs: 1e9, lockMs: 1e9 } });
        if (Et.method !== 'River CFR' || Ex.method !== 'River CFR' || Et.opts.length !== Ex.opts.length) { console.log(`   #${seed} ${name}: river grades ${Et.method} / ${Ex.method}, skipped`); continue; }
        const ev = E => E.res.base.map(r => r.ev), a = ev(Et), b = ev(Ex), bi = xs => xs.indexOf(Math.max(...xs));
        const pot = Et.pot, dEV = Math.max(...a.map((x, i) => Math.abs(x - b[i]))), cost = b[bi(b)] - b[bi(a)];
        const r = { seed, line: name, lineProb: L.p, board: board.map(PT.cardStr).join(''), hand: hero.map(PT.cardStr).join(''), tvHero, tvOpp, eqTracker: eqTr, eqExact: eqEx,
          opts: Et.opts.map(optName), evTracker: a, evExact: b, dEV, dEVpot: dEV * BB / pot, sameBest: bi(a) === bi(b) || cost < 1e-9, costPot: cost * BB / pot };
        /* the same river from Street CFR's lines (measured, not handed on) and from the ranges the app hands on (B9): the
           exact turn's when its lines include this one, else the trackers' */
        const drift = (...Hs) => {
          const Gv = structuredClone(G); Gv.fixedBoard[4] = rc; // the same river card as above (it is drawn as the turn ends)
          for (const H of Hs) if (H) PT.offerHandoff(Gv, H);
          for (const { q, a } of L.path) PT.act(Gv, seatOf(q), a.kind === 'bet' ? 'raise' : a.kind, a.to || 0);
          const RV = Gv.riverStart; if (!RV || Gv.board[4] !== rc) return null;
          const Ev = PT.evaluate(Gv, h, { deep: true, budget: { maxMs: 1e9, lockMs: 1e9 } });
          if (Ev.method !== 'River CFR' || Ev.opts.length !== Ex.opts.length) return null;
          const av = ev(Ev), dv = Math.max(...av.map((x, i) => Math.abs(x - b[i]))), cv = b[bi(b)] - b[bi(av)];
          return { from: RV.handoff ? RV.handoff.from : 'trackers', tvHero: rangeTV(RV.base[0], exHero, deadB), tvOpp: rangeTV(RV.base[1], exOpp, deadH), eq: riverEq(hero, board, RV.base[1]),
            evs: av, dEVpot: dv * BB / Ev.pot, sameBest: bi(av) === bi(b) || cv < 1e-9, costPot: cv * BB / Ev.pot };
        };
        r.quick = drift(Hq); r.final = drift(Ed.handoff);
        rows.push(r);
        console.log(`   #${seed} ${r.board} ${r.hand}, line ${name} (${pct(L.p)} of both ranges): total variation hero ${f3(tvHero)}, opponent ${f3(tvOpp)}; equity ${pct(eqTr)} tracker / ${pct(eqEx)} exact; river grade ${r.opts.map((o, i) => `${o} ${f2(a[i])}/${f2(b[i])}`).join('  ')} bb, best ${r.opts[bi(a)]}/${r.opts[bi(b)]}, cost ${pct(r.costPot)} pot [${lap()}]`);
        for (const [k, v] of [["Street CFR's lines", r.quick], ['the final handoff', r.final]]) if (v) console.log(`      from ${k} (${v.from}): total variation hero ${f3(v.tvHero)}, opponent ${f3(v.tvOpp)}; equity ${pct(v.eq)}; river grade ${r.opts.map((o, i) => `${o} ${f2(v.evs[i])}`).join('  ')} bb, off by ${pct(v.dEVpot)} of the pot, cost ${pct(v.costPot)}`);
      }
      sol.free();
    }
    console.log(`   ${rows.length} river starts: total variation between the tracker's range and the solve's, median hero ${f3(median(rows.map(r => r.tvHero)))} (max ${f3(maxOf(rows.map(r => r.tvHero)))}), opponent ${f3(median(rows.map(r => r.tvOpp)))} (max ${f3(maxOf(rows.map(r => r.tvOpp)))})`);
    console.log(`   the hero's river equity, tracker against solve: median |Δ| ${pts(median(rows.map(r => Math.abs(r.eqTracker - r.eqExact))))} points, max ${pts(maxOf(rows.map(r => Math.abs(r.eqTracker - r.eqExact))))}`);
    console.log(`   the final river grade from the tracker's ranges against the same from the solve's: option EVs off by median ${pct(median(rows.map(r => r.dEVpot)))} of the pot (max ${pct(maxOf(rows.map(r => r.dEVpot)))}); same best option in ${rows.filter(r => r.sameBest).length}/${rows.length}; the tracker-based best costs ${pct(meanOf(rows.map(r => r.costPot)))} of the pot on average, at most ${pct(maxOf(rows.map(r => r.costPot)))}`);
    const src = { trackers: rows.map(r => ({ tvHero: r.tvHero, tvOpp: r.tvOpp, eq: r.eqTracker, dEVpot: r.dEVpot, sameBest: r.sameBest, costPot: r.costPot, from: 'trackers' })), quick: rows.map(r => r.quick).filter(Boolean), final: rows.map(r => r.final).filter(Boolean) };
    const sum = {};
    for (const [k, xs] of Object.entries(src)) {
      sum[k] = { n: xs.length, tvHero: median(xs.map(v => v.tvHero)), tvOpp: median(xs.map(v => v.tvOpp)), eqOff: median(rows.map((r, i) => k === 'trackers' ? Math.abs(r.eqTracker - r.eqExact) : r[k] ? Math.abs(r[k].eq - r.eqExact) : null).filter(x => x != null)),
        dEVpot: median(xs.map(v => v.dEVpot)), dEVmax: maxOf(xs.map(v => v.dEVpot)), same: xs.filter(v => v.sameBest).length, cost: meanOf(xs.map(v => v.costPot)), costMax: maxOf(xs.map(v => v.costPot)),
        from: xs.reduce((o, v) => (o[v.from] = (o[v.from] || 0) + 1, o), {}) };
      console.log(`   river ranges from ${k === 'trackers' ? 'the trackers alone' : k === 'quick' ? "Street CFR's lines (not handed on)" : 'the final handoff'} (${Object.entries(sum[k].from).map(([f, n]) => `${n} from ${f}`).join(', ')}): total variation median hero ${f3(sum[k].tvHero)}, opponent ${f3(sum[k].tvOpp)}; equity off by median ${pts(sum[k].eqOff)} points; river grade EVs off by median ${pct(sum[k].dEVpot)} of the pot (max ${pct(sum[k].dEVmax)}); same best option ${sum[k].same}/${sum[k].n}; its best costs ${pct(sum[k].cost)} on average, at most ${pct(sum[k].costMax)}`);
    }
    ok(rows.length >= Math.ceil(N_DRIFT / 2), `8 river starts compared: ${rows.length} (from ${spots.length} turn spots)`);
    // B9's aim: the final river grade's ranges come from the solves, and its EVs drift at most half as much as from the trackers
    ok(sum.final.n === rows.length && sum.final.dEVpot <= 0.5 * sum.trackers.dEVpot,
      `8 the final river grade from the handed-on ranges: EVs off by median ${pct(sum.final.dEVpot)} of the pot against ${pct(sum.trackers.dEVpot)} from the trackers alone (want at most half)`);
    M.rangeDrift = rows; M.rangeDriftSummary = sum;
  }
}

/* ---------- 9. flop: the app's Street CFR grade against an exact flop solve ---------- */
/* The reference is tools/flop_ref, built on postflop-solver (AGPL-3.0: a developer's tool, never part of the app; see
   tools/flop_ref/README.md). It solves the whole flop exactly: the flop's, the turn's and the river's betting over every
   turn and river card, from the same ranges (the range tracker's at the flop's start, the ones Street CFR starts from),
   pot, effective stack and line to the hero's decision, with the hero's options added to its tree. Section 5's
   comparison, for the flop. The section is skipped (not failed) when the tool is not built. */
const FLOP_REF = path.join(ROOT, 'tools', 'flop_ref', 'target', 'release', process.platform === 'win32' ? 'flop_ref.exe' : 'flop_ref');
/* the exact trees, in postflop-solver's notation: [bets, raises] per street (the hero's own options are added at its
   decision); allin adds an all-in where the biggest bet is at most that many pots. The memory figures are 16-bit
   storage, measured on four spots here (32-bit is twice as much):
     wide    the street solver's own tree on every street (33%, 75%, 150% bets, 2.5x raises): 20 to 140 GB
     medium  two turn sizes, one river size, no raises after the flop: 6 to 11 GB
     small   one size on the turn and the river, no raises after the flop: 3.5 to 6.5 GB, about 5 minutes a spot on
             16 threads (the default, --flop-tree picks another)
   An all-in stays open on every street (allin 1.5). Thinner later streets make the reference a different game from
   the street solver's; --flop-sens re-solves the first spots on the medium tree to show how much that moves it. */
const FLOP_REF_TREES = {
  wide: { flop: ['33%, 75%, 150%', '2.5x'], turn: ['33%, 75%, 150%', '2.5x'], river: ['33%, 75%, 150%', '2.5x'], allin: 1.5 },
  medium: { flop: ['33%, 75%', '2.5x'], turn: ['50%, 100%', ''], river: ['75%', ''], allin: 1.5 },
  small: { flop: ['33%, 75%', '2.5x'], turn: ['75%', ''], river: ['75%', ''], allin: 1.5 }
};
const FLOP_REF_TREE = FLOP_REF_TREES[FLOP_TREE_NAME];
if (!FLOP_REF_TREE) throw new Error('--flop-tree: one of ' + Object.keys(FLOP_REF_TREES).join(', '));
const FLOP_REF_TARGET = 0.002, FLOP_REF_ITERS = 2000, FLOP_REF_KEEP = 0.004, FLOP_REF_MAX_BYTES = FLOP_MAX_BYTES, FLOP_SENS_TREE = FLOP_REF_TREES.medium;
// postflop-solver's hand index (its card_pair_to_index): cards as 4 · rank + suit, like the app's (its suits are named
// in another order, which changes nothing: only ranks matter to a hand's strength)
const pfIndex = (a, b) => { const c1 = Math.min(a, b), c2 = Math.max(a, b); return c1 * (101 - c1) / 2 + c2 - 1; };
/* one run of the tool: o = { board, pot, stack, tree, line, options, target, iters, compress, ranges: [OOP, IP] as
   1326 weights in postflop-solver's order }; the result in chips, its exploitability as a fraction of the pot.
   A successful run is filed in the reference cache under its whole input file (the thread count aside), and the
   tool's binary is its build */
let flopRefRun = 0, FLOP_REF_BUILD = null;
function runFlopRef(o) {
  const T = o.tree, input = [
    ['board', o.board.join(' ')], ['pot', o.pot], ['stack', o.stack],
    ['flop_bet', T.flop[0]], ['flop_raise', T.flop[1]], ['turn_bet', T.turn[0]], ['turn_raise', T.turn[1]], ['river_bet', T.river[0]], ['river_raise', T.river[1]],
    ['allin', T.allin], ['line', o.line.join(' ')], ['options', [...new Set(o.options)].join(' ')],
    ['target', o.target], ['max_iter', o.iters], ['compress', o.compress == null ? 2 : o.compress], ['max_bytes', o.maxBytes || FLOP_REF_MAX_BYTES], ['force', o.force ? 1 : 0],
    ['range_oop', Array.from(o.ranges[0], x => +x.toPrecision(7)).join(' ')], ['range_ip', Array.from(o.ranges[1], x => +x.toPrecision(7)).join(' ')]
  ].map(([k, v]) => k + '\t' + v).join('\n') + '\n';
  const run = REF.memo('flop', { v: REF_CACHE_VERSION, input }, () => {
    const file = path.join(require('os').tmpdir(), `flop_ref_${process.pid}_${flopRefRun++}.txt`);
    fs.writeFileSync(file, input + 'threads\t' + (o.threads || require('os').cpus().length) + '\n');
    const p = require('child_process').spawnSync(FLOP_REF, [file], { encoding: 'utf8', maxBuffer: 1 << 26 });
    fs.unlinkSync(file);
    return { stdout: p.stdout || '', status: p.status, err: String(p.stderr || p.error && p.error.message || '') };
  }, { build: FLOP_REF_BUILD || (FLOP_REF_BUILD = fileHash(FLOP_REF)), keep: v => v.status === 0 });
  const r = { stdout: run.value.stdout, status: run.value.status, stderr: run.value.err };
  const out = { hands: new Map(), cached: run.cached };
  for (const ln of (r.stdout || '').split('\n')) {
    const f = ln.trim().split(' '); if (!f[0]) continue;
    if (f[0] === 'memory') { out.mem32 = +f[1]; out.mem16 = +f[2]; }
    else if (f[0] === 'solve') { out.iters = +f[1]; out.expl = +f[2] / o.pot; out.ms = +f[3]; out.compressed = f[4] === '16'; }
    else if (f[0] === 'player') out.player = +f[1];
    else if (f[0] === 'share') out.share = +f[1];
    else if (f[0] === 'reach') { const w = new Float64Array(1326); for (let i = 2; i + 2 < f.length; i += 3) w[pfIndex(+f[i], +f[i + 1])] = +f[i + 2]; (out.reach = out.reach || [])[+f[1]] = w; }
    else if (f[0] === 'actions') out.acts = f.slice(1);
    else if (f[0] === 'hand') {
      const n = out.acts.length, k = PT.CIDX[+f[1] * 52 + +f[2]];
      out.hands.set(k, { w: +f[3], ev: f.slice(4, 4 + n).map(Number), fr: f.slice(4 + n, 4 + 2 * n).map(Number) });
    }
  }
  if (r.status !== 0) out.fail = (r.stderr || r.error && r.error.message || 'exit ' + r.status).trim().slice(0, 300);
  // each option's action at the decision: by kind, and for a bet or raise by amount
  const amt = s => /^[BRA]/.test(s) ? +s.slice(1) : null;
  if (!out.fail) out.at = o.options.map(c => out.acts.findIndex(a => amt(c) == null ? a === c : amt(a) === amt(c)));
  return out;
}
/* weights over the app's combo indices → postflop-solver's order, scaled to a largest weight of 1 */
function toPfRange(src, keepK) {
  const out = new Float64Array(1326);
  let mx = 0; for (let k = 0; k < PT.NC; k++) mx = Math.max(mx, src[k]);
  for (let k = 0; k < PT.NC; k++) out[pfIndex(PT.CA[k], PT.CB[k])] = mx > 0 ? src[k] / mx : 0;
  if (keepK != null) { const j = pfIndex(PT.CA[keepK], PT.CB[keepK]); if (!(out[j] > 0)) out[j] = 1e-6; }
  return out;
}
/* The flop spot as the tool takes it: the ranges at the flop's start, pot, effective stack, the line to the hero's
   decision and the hero's options (an aggressive action is a bet when nothing was bet before it on the street, a raise
   after, and the all-in at the effective stack); `more` overrides runFlopRef's settings (maxBytes 1: only measure the
   memory, which the tool prints before it allocates).
   Re-rooting: when a line leads to the decision, the whole-flop solve's values there are only as converged as the line
   is common (exploitability weighs a decision by how often it is reached; on a turn line 2.7% of the opponent's range
   takes, tests/t_accuracy.js §5's reference moved a hand's call EV from −0.32bb to +1.28bb and back to −1.32bb as its
   target went from 0.1% to 0.02% and 0.005% of the pot). So the spot is solved again with the line forced (every other
   action along it removed) and both ranges set to the first solve's reach at the decision: the decision's own game,
   given the ranges an equilibrium brings to it. Its values are the reference; the first solve's are kept as `street`. */
function flopRefSolve(G, h, opts, tree, more) {
  const S = G.streetStart, MO = PT.cfrSpotMoney(G, h, S, false);
  if (!MO) return null;
  const eff = MO.eff, hp = MO.hp, heroK = PT.CIDX[G.players[h].hand[0] * 52 + G.players[h].hand[1]];
  let bet = false;
  const aggr = to => { const s = (to >= eff ? 'A' : bet ? 'R' : 'B') + Math.round(Math.min(to, eff)); bet = true; return s; };
  const line = MO.line.map(x => x.kind === 'check' ? 'X' : x.kind === 'call' ? 'C' : x.kind === 'fold' ? 'F' : aggr(x.to));
  const betNow = bet;
  const codes = opts.map(o => o.kind === 'fold' ? 'F' : o.kind === 'check' ? 'X' : o.kind === 'call' ? 'C' : (Math.min(o.to, eff) >= eff ? 'A' : betNow ? 'R' : 'B') + Math.round(Math.min(o.to, eff)));
  const base = { board: G.board.slice(0, 3), pot: MO.P0, stack: eff, tree: tree || FLOP_REF_TREE, line, options: codes, target: FLOP_REF_TARGET, iters: FLOP_REF_ITERS };
  const check = r => r.fail || (r.player !== hp ? `the hero's decision belongs to player ${r.player} in the exact tree, not ${hp}`
    : r.at.some(j => j < 0) ? `options ${codes.join(' ')} not all among the exact tree's actions ${r.acts.join(' ')}` : null);
  const out = runFlopRef(Object.assign({}, base, { ranges: [toPfRange(S.base[0], hp === 0 ? heroK : null), toPfRange(S.base[1], hp === 1 ? heroK : null)] }, more));
  Object.assign(out, { line, codes, P0: MO.P0, eff, hp });
  out.fail = check(out) || undefined;
  if (!out.fail && line.length && !(more && more.maxBytes)) {
    if (!out.reach || !out.reach[0] || !out.reach[1]) { out.fail = 'no reach at the decision to re-root from'; return out; }
    const hj = pfIndex(PT.CA[heroK], PT.CB[heroK]);
    const rr = out.reach.map((w, q) => { let mx = 0; for (const x of w) mx = Math.max(mx, x); const r = w.map(x => mx > 0 ? x / mx : 0); if (q === hp && !(r[hj] > 0)) r[hj] = 1e-6; return r; });
    const sub = runFlopRef(Object.assign({}, base, { ranges: rr, force: 1 }, more));
    const why = check(sub);
    if (why) { out.fail = 're-rooted solve: ' + why; return out; }
    out.street = { hands: out.hands, at: out.at, acts: out.acts, iters: out.iters, expl: out.expl, ms: out.ms };
    Object.assign(out, { hands: sub.hands, at: sub.at, acts: sub.acts, reroot: { iters: sub.iters, expl: sub.expl, ms: sub.ms, mem32: sub.mem32, mem16: sub.mem16, compressed: sub.compressed, cached: sub.cached } });
  }
  return out;
}
/* The tool against the app's own exact turn solver (wasm_solver.js, itself checked against the JavaScript solvers in
   tests/t_wasm.js), on turns where the hero acts first, with the same tree in both (check or all-in on the turn and
   on the river) and the same weights (the app solver's): every hero hand's EV of each action, and the game's value
   for the hero. Two solves of one zero-sum game, each within ε of equilibrium (postflop-solver's exploitability: the
   mean of the two players' best-response gains), give values at most 2·(ε₁ + ε₂) apart. */
function flopRefCheck(n) {
  const AI = { bets: [], raises: [], allIn: true, maxRaises: 1 }, rows = [];
  const spots = spreadSpots(2, n, k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100][k % 2], stage: 'chip', ante: false }), 81000,
    G => SP.nLive(G) === 2 && !G.prizes && G.streetStart && PT.cfrSpotMoney(G, G.hero, G.streetStart, false).line.length === 0);
  for (const { G, seed } of spots) {
    const h = G.hero, spec = PT.wasmTurnSpec(G, h, 'base', []);
    if (!spec) continue;
    spec.tree = Object.assign({}, spec.tree, AI, { extra: [], exactEnd: false }); spec.riverTree = Object.assign({}, AI);
    Object.assign(spec, { maxIter: 6000, maxMs: 1e9, target: 0.0001, checkEvery: 25 });
    const sol = PT.wasmTurn(spec), nv = sol.nodeValues(0), N = sol.N, nd = sol.tree[0], c = [nd.c0, nd.c1];
    const wq = q => { const w = new Float64Array(PT.NC); spec.keep.forEach((k, i) => { w[k] = spec.w[q][i]; }); return toPfRange(w); };
    const codes = nv.acts.map(a => a.kind === 'check' ? 'X' : 'A' + spec.eff);
    const ref = runFlopRef({ board: G.board.slice(), pot: spec.P0, stack: spec.eff, tree: { flop: ['a', ''], turn: ['a', ''], river: ['a', ''], allin: 0 }, line: [], options: codes,
      target: 0.0001, iters: 6000, compress: 0, ranges: [wq(0), wq(1)] });
    if (ref.fail || ref.player !== spec.hp || ref.at.some(j => j < 0)) { console.log(`   check #${seed}: the tool failed: ${ref.fail || `player ${ref.player}, actions ${ref.acts}`}`); sol.free(); continue; }
    let dMax = 0, dSum = 0, cnt = 0, dPl = 0, va = 0, vr = 0, wt = 0;
    for (let i = 0; i < N; i++) {
      const k = spec.keep[i], R = ref.hands.get(k);
      if (!R || !(spec.w[spec.hp][i] > 0)) continue;
      const app = nv.acts.map((a, j) => PT.cfrToBB(spec, G, h, nv.vals[j * N + i], c[spec.hp], c) * BB), exact = ref.at.map(j => R.ev[j]);
      if (app.some(x => !Number.isFinite(x))) continue;
      for (let j = 0; j < app.length; j++) { const d = Math.abs(app[j] - exact[j]) / spec.P0; dMax = Math.max(dMax, d); dSum += d; cnt++; if (R.fr[ref.at[j]] >= 0.05 && nv.strat[j * N + i] >= 0.05) dPl = Math.max(dPl, d); }
      // the hand's value under each solve's own strategy, weighted alike (the tool's weights: range × compatible opponent hands)
      va += R.w * nv.acts.reduce((s, a, j) => s + nv.strat[j * N + i] * app[j], 0); vr += R.w * ref.at.reduce((s, j, x) => s + R.fr[j] * exact[x], 0); wt += R.w;
    }
    const dV = Math.abs(va - vr) / wt / spec.P0, bound = 2 * (sol.exploitPct + ref.expl);
    rows.push({ seed, board: G.board.map(PT.cardStr).join(''), N, hands: cnt / codes.length, dMax, dMean: dSum / cnt, dPlayed: dPl, dV, bound, appExpl: sol.exploitPct, refExpl: ref.expl });
    console.log(`   check #${seed} ${G.board.map(PT.cardStr).join('')}, pot ${f2(spec.P0 / BB)}bb, behind ${f2(spec.eff / BB)}bb, ${cnt / codes.length} hero hands: per-hand EV of check and all-in apart by mean ${pct(dSum / cnt)}, max ${pct(dMax)} of the pot (actions both solves play with the hand, ≥ 5%: max ${pct(dPl)}); the hero's game value ${pct(dV)} apart (bound ${pct(bound)}: app ${pct(sol.exploitPct)}, tool ${pct(ref.expl)} exploitable)`);
    sol.free();
  }
  return rows;
}
/* the hero's hand, then hands drawn from the hero's flop-start range by weight (no card shared with the board) */
function sampleFlopHands(G, hp, seed, n) {
  const w = G.streetStart.base[hp], h = G.players[G.hero].hand, heroK = PT.CIDX[h[0] * 52 + h[1]], dead = new Uint8Array(52);
  for (const c of G.board) dead[c] = 1;
  const out = [heroK], left = [];
  for (let k = 0; k < PT.NC; k++) if (w[k] > 0 && k !== heroK && !dead[PT.CA[k]] && !dead[PT.CB[k]]) left.push(k);
  const R = rng(seed * 7919 + 17);
  while (out.length < n && left.length) {
    let tot = 0; for (const k of left) tot += w[k];
    let x = R() * tot, at = 0; for (; at < left.length - 1; at++) { x -= w[left[at]]; if (x <= 0) break; }
    out.push(left[at]); left.splice(at, 1);
  }
  return out;
}
if (want(9)) {
  console.log('\n== 9 flop: the app\'s Street CFR grade against an exact flop solve (tools/flop_ref) ==');
  if (!fs.existsSync(FLOP_REF)) console.log(`   ${path.relative(ROOT, FLOP_REF)} is not built (see tools/flop_ref/README.md): section skipped`);
  else {
    // first, the tool against the app's exact turn solver on the same games
    if (wasmOn()) {
      const chk = flopRefCheck(N_FLOP_CHECK);
      /* the game values must agree within the bound; a hand's EV of an action both solves play with it (≥ 5%) is pinned down
         too, within 1% of the pot; an action a hand never takes has no unique EV (it depends on how the opponent would
         answer a line nobody takes), so those are only reported */
      ok(chk.length >= Math.ceil(N_FLOP_CHECK / 2) && chk.every(r => r.dV <= r.bound && r.dPlayed <= 0.01), `9 the tool and the app's exact turn solver on the same turn games (check or all-in on both streets): game values within 2·(ε₁ + ε₂) in ${chk.filter(r => r.dV <= r.bound).length}/${chk.length} (worst ${pct(maxOf(chk.map(r => r.dV)))} of the pot); EVs of actions both play with the hand apart by at most ${pct(maxOf(chk.map(r => r.dPlayed)))} (limit 1%); all per-hand EVs apart by mean ${pct(meanOf(chk.map(r => r.dMean)))}, max ${pct(maxOf(chk.map(r => r.dMax)))}`);
      M.flopCheck = chk;
    }
    const cashOpt = k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false });
    const spots = [
      ...spreadSpots(1, N_FLOP, cashOpt, 79000, G => SP.nLive(G) === 2 && !G.prizes).map(x => Object.assign(x, { kind: 'cash' })),
      ...spreadSpots(1, N_FLOP_MORE, cashOpt, 80000, G => SP.nLive(G) === 2 && !G.prizes && PT.legal(G, G.hero).toCall > 0).map(x => Object.assign(x, { kind: 'facing a bet' }))];
    const CA = [], CC = [], CS = [], CR = [], spotsOut = [], notSolved = [];
    for (const { G, seed, kind } of spots) {
      const h = G.hero, hand0 = G.players[h].hand.slice(), E0 = PT.evaluate(G, h, {});
      if (E0.method !== 'Street CFR') { console.log(`   #${seed}: graded by ${E0.method}, skipped`); continue; }
      const ref = flopRefSolve(G, h, E0.opts);
      if (!ref || ref.fail) { console.log(`   #${seed} ${G.board.map(PT.cardStr).join('')}: no exact solve: ${ref ? ref.fail : 'no spot'}`); notSolved.push({ seed, why: ref ? ref.fail : 'no spot', mem32: ref && ref.mem32, mem16: ref && ref.mem16 }); continue; }
      if (ref.expl > FLOP_REF_KEEP || (ref.reroot && ref.reroot.expl > FLOP_REF_KEEP)) {
        console.log(`   #${seed} ${G.board.map(PT.cardStr).join('')}: the exact solve reached only ${pct(ref.expl)} pot in ${(ref.ms / 1000).toFixed(0)} s (${ref.iters} iterations)${ref.reroot ? `, re-rooted ${pct(ref.reroot.expl)}` : ''}, left out`);
        notSolved.push({ seed, why: 'not converged', expl: ref.expl, iters: ref.iters, ms: ref.ms, mem32: ref.mem32, mem16: ref.mem16 }); continue;
      }
      const hands = sampleFlopHands(G, ref.hp, seed, N_HANDS), rowsOut = [], streetExpl = [], convExpl = [], facing = PT.legal(G, h).toCall > 0;
      let unreached = 0;
      for (const k of hands) {
        // postflop-solver gives a hand that never reaches the decision (its own line skips it) EVs of 0: no reference
        const R = ref.hands.get(k); if (!R || !(R.w > 0)) { unreached++; continue; }
        G.players[h].hand = [PT.CA[k], PT.CB[k]];
        const refEV = ref.at.map((j, i) => E0.opts[i].kind === 'fold' ? 0 : R.ev[j] / BB);
        const refFreq = { key: ref.at, f: ref.at.map((j, i) => ref.at.indexOf(j) === i ? R.fr[j] : 0) };
        const Ea = PT.evaluate(G, h, {}), Ec = PT.evaluate(G, h, { budget: { maxMs: 1e9, maxIter: 4000, target: 0.0005, minIter: 0 } });
        if (Ea.method !== 'Street CFR' || Ec.method !== 'Street CFR') continue;
        const a = compare(Ea.opts, Ea.res.base, refEV, refFreq, Ea.pot), cc = compare(Ec.opts, Ec.res.base, refEV, refFreq, Ec.pot);
        a.hand = cc.hand = handStr(k); a.hero = cc.hero = k === hands[0]; a.kind = cc.kind = kind; a.facing = cc.facing = facing;
        CA.push(a); CC.push(cc); streetExpl.push(Ea.expl); convExpl.push(Ec.expl);
        // the whole-flop solve's own values at the decision, against the re-rooted reference
        let refStreet = null;
        const Rs = ref.street && ref.street.hands.get(k);
        if (Rs && Rs.w > 0) {
          refStreet = ref.street.at.map((j, i) => E0.opts[i].kind === 'fold' ? 0 : Rs.ev[j] / BB);
          const cs = compare(E0.opts, ref.street.at.map((j, i) => ({ ev: refStreet[i], freq: ref.street.at.indexOf(j) === i ? Rs.fr[j] : 0 })), refEV, refFreq, E0.pot);
          cs.hand = a.hand; CR.push(cs);
        }
        rowsOut.push({ hand: a.hand, hero: a.hero, opts: Ea.opts.map(optName), ref: refEV, refStreet, app: a.app, conv: cc.app, freqRef: refFreq.f, dEVapp: a.dEV, dEVconv: cc.dEV, dPlayedApp: a.dPlayed, dPlayedConv: cc.dPlayed,
          lossApp: a.lossPot, lossConv: cc.lossPot, agreeApp: a.agree, agreeConv: cc.agree, appExpl: Ea.expl, convExpl: Ec.expl, tvApp: a.tv, tvConv: cc.tv, rerootApp: !!Ea.cfr.rerooted, rerootConv: !!Ec.cfr.rerooted });
      }
      restoreHand(G, h, hand0);
      const s = { seed, kind, facing, board: G.board.map(PT.cardStr).join(''), tableSize: G.n, line: ref.line.join(' ') || 'first to act', lineShare: ref.share, options: ref.codes.join(' '), P0: ref.P0, eff: ref.eff,
        iters: ref.iters, refExpl: ref.expl, refMs: ref.ms, refCached: ref.cached, reroot: ref.reroot ? { iters: ref.reroot.iters, expl: ref.reroot.expl, ms: ref.reroot.ms, cached: ref.reroot.cached, memoryMB: Math.round((ref.reroot.compressed ? ref.reroot.mem16 : ref.reroot.mem32) / 1048576) } : null, memoryMB: Math.round((ref.compressed ? ref.mem16 : ref.mem32) / 1048576), compressed: ref.compressed, mem32MB: Math.round(ref.mem32 / 1048576), mem16MB: Math.round(ref.mem16 / 1048576), hands: rowsOut };
      spotsOut.push(s);
      // what each tree would need for this spot, measured without solving
      s.memByTreeMB = {};
      for (const [n, T] of Object.entries(FLOP_REF_TREES)) { const r = flopRefSolve(G, h, E0.opts, T, { maxBytes: 1, threads: 1, iters: 1 }); s.memByTreeMB[n] = [Math.round(r.mem32 / 1048576), Math.round(r.mem16 / 1048576)]; }
      const wA = rowsOut.reduce((m, r) => Math.max(m, r.dEVapp), 0), wC = rowsOut.reduce((m, r) => Math.max(m, r.dEVconv), 0), nRe = rowsOut.filter(r => r.rerootApp || r.rerootConv).length;
      console.log(`   #${seed} ${s.board} ${G.n}-handed, pot ${f2(s.P0 / BB)}bb, stacks behind ${f2(s.eff / BB)}bb, line: ${s.line} (${pct(s.lineShare)} of the opponent's range takes it in the exact solve), options ${s.options}: exact ${s.iters} iterations, ${pct(s.refExpl)} pot, ${(s.refMs / 1000).toFixed(1)} s${s.refCached ? ', cached' : ''}${s.reroot ? ` (re-rooted at the decision: ${s.reroot.iters} iterations, ${pct(s.reroot.expl)} pot, ${(s.reroot.ms / 1000).toFixed(1)} s, ${s.reroot.memoryMB} MB${cachedTag(s.reroot)})` : ''}, ${s.memoryMB} MB${s.compressed ? ' (16-bit)' : ''} (32-bit ${s.mem32MB} MB, 16-bit ${s.mem16MB} MB; each tree, 32-bit/16-bit: ${Object.entries(s.memByTreeMB).map(([n, m]) => `${n} ${(m[0] / 1024).toFixed(1)}/${(m[1] / 1024).toFixed(1)} GB`).join(', ')}); Street CFR reports ${pct(median(streetExpl))} pot (converged ${pct(median(convExpl))}); ${rowsOut.length} hands${unreached ? ` (${unreached} drawn that never reach the decision in the exact solve, left out)` : ''}: worst option EV ${f3(wA)}bb (converged ${f3(wC)}bb)${nRe ? `; Street CFR re-rooted for ${nRe} hands` : ''} [${lap()}]`);
      console.log(`      hand   option app/converged/exact EV (bb)${s.reroot ? ' [the whole-flop solve\'s value]' : ''} ...   best option app/converged/exact, what the app's best costs in the exact solve`);
      for (const r of rowsOut) console.log(`      ${r.hand}${r.hero ? '*' : ' '} ${r.opts.map((o, i) => `${o} ${f2(r.app[i])}/${f2(r.conv[i])}/${f2(r.ref[i])}${r.refStreet ? ` [${f2(r.refStreet[i])}]` : ''}`).join('  ')}   best ${r.opts[r.app.indexOf(Math.max(...r.app))]}/${r.opts[r.conv.indexOf(Math.max(...r.conv))]}/${r.opts[r.ref.indexOf(Math.max(...r.ref))]}, cost ${pct(r.lossApp)}`);
      /* the reference's own dependence on its tree: the same spot on the medium tree, for the same hands, compared like
         the app (the small tree's EVs and mixes in the app's place) */
      if (spotsOut.length <= N_FLOP_SENS) {
        const ref2 = flopRefSolve(G, h, E0.opts, FLOP_SENS_TREE);
        if (!ref2 || ref2.fail || ref2.expl > FLOP_REF_KEEP || (ref2.reroot && ref2.reroot.expl > FLOP_REF_KEEP)) console.log(`      medium tree: ${ref2 && ref2.fail ? ref2.fail : ref2 ? `reached only ${pct(ref2.expl)} pot` : 'no spot'}`);
        else {
          const rows2 = [];
          for (const k of hands) {
            const R = ref.hands.get(k), R2 = ref2.hands.get(k); if (!R || !R2 || !(R.w > 0) || !(R2.w > 0)) continue;
            const rowsSmall = ref.at.map((j, i) => ({ ev: E0.opts[i].kind === 'fold' ? 0 : R.ev[j] / BB, freq: ref.at.indexOf(j) === i ? R.fr[j] : 0 }));
            const ev2 = ref2.at.map((j, i) => E0.opts[i].kind === 'fold' ? 0 : R2.ev[j] / BB), fr2 = { key: ref2.at, f: ref2.at.map((j, i) => ref2.at.indexOf(j) === i ? R2.fr[j] : 0) };
            const c = compare(E0.opts, rowsSmall, ev2, fr2, E0.pot); c.hand = handStr(k); CS.push(c); rows2.push({ hand: c.hand, medium: ev2, small: c.app, freqMedium: fr2.f, dPlayed: c.dPlayed, loss: c.lossPot, agree: c.agree });
          }
          s.medium = { iters: ref2.iters, expl: ref2.expl, lineShare: ref2.share, ms: ref2.ms, memoryMB: Math.round((ref2.compressed ? ref2.mem16 : ref2.mem32) / 1048576), compressed: ref2.compressed, hands: rows2 };
          console.log(`      medium tree: ${ref2.iters} iterations, ${pct(ref2.expl)} pot, line share ${pct(ref2.share)}, ${(ref2.ms / 1000).toFixed(1)} s, ${s.medium.memoryMB} MB${ref2.compressed ? ' (16-bit)' : ''}; against it the small tree's EVs of the options played are off by at most ${f3(maxOf(rows2.map(r => r.dPlayed)))}bb, and its best option costs at most ${pct(maxOf(rows2.map(r => r.loss)))} of the pot [${lap()}]`);
          for (const r of rows2) console.log(`      ${r.hand}  ${E0.opts.map((o, i) => `${optName(o)} ${f2(r.small[i])}/${f2(r.medium[i])}`).join('  ')}   (small/medium tree)`);
        }
      }
    }
    if (CA.length) {
      const SA = summarize('Street CFR at the app\'s budget (the quick flop grade) against the exact flop solve', CA);
      const SC = summarize('Street CFR converged against the exact flop solve', CC);
      // by the hero's situation (a spot drawn for the first list can face a bet too)
      const bySituation = {};
      for (const [kd, f] of [['first to act or checked to', false], ['facing a bet', true]]) if (CA.some(c => c.facing === f)) bySituation[kd] = { app: summarize(`${kd}: the quick grade`, CA.filter(c => c.facing === f)), conv: summarize(`${kd}: converged`, CC.filter(c => c.facing === f)) };
      const SS = CS.length ? summarize('the reference on the small tree against the same on the medium tree (how much the tree moves the reference)', CS) : null;
      const SR = CR.length ? summarize('the whole-flop solve\'s values at a line\'s decision against the re-rooted reference (how far from converged the whole-flop solve is there)', CR) : null;
      // what an exact flop solve needs, per tree (the WebAssembly build of the app's solver can address at most 4 GB)
      const memSum = {};
      for (const n of Object.keys(FLOP_REF_TREES)) {
        const m16 = spotsOut.map(s => s.memByTreeMB[n][1]);
        memSum[n] = { min16MB: Math.min(...m16), max16MB: Math.max(...m16), under4GB: m16.filter(x => x < 4096).length, of: m16.length };
      }
      console.log(`   memory of an exact flop solve with 16-bit storage, over the ${spotsOut.length} spots: ${Object.entries(memSum).map(([n, x]) => `${n} tree ${(x.min16MB / 1024).toFixed(1)}–${(x.max16MB / 1024).toFixed(1)} GB (under 4 GB in ${x.under4GB}/${x.of})`).join(', ')}`);
      M.flop = { app: SA, converged: SC, bySituation, treeSensitivity: SS, wholeFlopVsReroot: SR, memoryByTree: memSum, spots: spotsOut, notSolved, tree: FLOP_REF_TREE, sensTree: FLOP_SENS_TREE, target: FLOP_REF_TARGET, keepAt: FLOP_REF_KEEP };
    } else M.flop = { spots: spotsOut, notSolved, tree: FLOP_REF_TREE };
    ok(spotsOut.length >= Math.ceil((N_FLOP + N_FLOP_MORE) / 2), `9 exact flop solves compared on ${spotsOut.length} of ${spots.length} spots (each ${pct(FLOP_REF_KEEP)} pot or better; reached: median ${pct(median(spotsOut.map(s => s.refExpl)))}, worst ${pct(maxOf(spotsOut.map(s => s.refExpl)))}; memory median ${median(spotsOut.map(s => s.memoryMB))} MB, max ${maxOf(spotsOut.map(s => s.memoryMB))} MB; ${notSolved.length} not solved)`);
  }
}

if (REF.stats.hit + REF.stats.miss) { console.log('\n' + REF.report()); M.refCache = { dir: path.relative(ROOT, CACHE_DIR), read: !NO_CACHE && !REFRESH, write: !NO_CACHE, stats: REF.stats }; }
console.log(`\n${pass} passed, ${fail} failed (${lap()})`);
for (const f of failed) console.log('  FAIL ' + f);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ pass, fail, failed, measurements: M }, null, 1));
process.exit(fail ? 1 : 0);
