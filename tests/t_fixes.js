/* Checks for the accuracy roadmap's fixes (docs/accuracy/README.md).
   Usage: node tests/t_fixes.js
     1 equivalent all-ins: a raise to what the biggest opponent stack can match, or more, plays exactly like the all-in
       (the rest comes back), so the hero's options hold at most one such raise; a custom size beyond it is graded as the
       all-in; and the spot from the accuracy run where two such options showed (#3041784678) now has one
     2 the preflop equity table (eqdata.js): the exact enumeration's values (docs/accuracy/exact_preflop_equity.json)
       to within half a 1/65535 step, A vs B + B vs A = 1, a class against itself 1/2, and no bigger than before
     3 the equity the grade quotes in the vs. Table view: against the opponents' real ranges (on multiway turns, checked
       against a full enumeration of the per-runout rule of 4), on the lookahead and on River CFR with a style lock, and
       equal to the balanced one when the table plays balanced
     4 multiway equity (B8, evaluate.js multiEquity): the tie-count recursion against a brute force over every
       combination of the opponents' outcomes (beaten, tied, ahead, or not in the pot), on made-up runouts with three and
       four opponents; and heads-up it is the plain equity, ties counted half
     5 deep preflop jams and multiway preflop equity: the reported spot (9-max cash, three calling stations limp, CO
       jams T5s for 107bb with a reg, a nit and a maniac behind) grades the jam below folding in both views, with the
       players left folding no more than a pure bluff needs; AA still jams for profit, 72o folds; preMultiEquity against
       an independent brute-force sampler, exact heads-up, finite on ranges too tight to share out, reproducible, and
       leaving the game's random stream alone
   The re-root threshold has its own measurement, tests/t_reroot.js. Exit code 1 if anything fails. */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const ROOT = path.resolve(__dirname, '..'), JS = path.join(ROOT, 'public', 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs'];
const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout }; ctx.globalThis = ctx; vm.createContext(ctx);
for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
const PT = ctx.PT; PT.initStrategy();
const SP = require('./lib/spots.js')(PT);
let pass = 0, fail = 0; const failed = [];
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }

/* ---------- 1. equivalent all-ins ---------- */
console.log('== 1 a raise no opponent can match in full is the all-in ==');
{
  const formats = [
    { format: 'mtt', stage: 'bubble', tableSize: 9 }, { format: 'mtt', stage: 'early', tableSize: 9 }, { format: 'mtt', stage: 'final', tableSize: 9 },
    { format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false }, { format: 'cash', tableSize: 2, depth: 200, stage: 'chip', ante: false }];
  let decisions = 0, covering = 0, bad = [], customBad = [], custom = 0;
  for (let f = 0; f < formats.length; f++) for (let street = 0; street <= 3; street++) for (let i = 0; i < 60; i++) {
    const seed = (91000 + f * 7919 + street * 104729 + i * 0x9E3779B1) >>> 0, G = SP.spotAt(street, seed, formats[f]);
    if (!G) continue;
    const h = G.hero, L = PT.legal(G, h);
    if (!L.canRaise) continue;
    decisions++;
    const cover = PT.coverTo(G, h), raises = PT.heroOptions(G, h).filter(o => o.kind === 'raise').map(o => o.to);
    if (cover < L.maxTo) covering++;
    // every raise is either clearly below what can be matched or the all-in itself, and no size repeats
    const wrong = raises.filter(t => t !== L.maxTo && t >= cover * 0.9);
    if (wrong.length || new Set(raises).size !== raises.length || !raises.includes(L.maxTo)) bad.push(`#${seed} street ${street}: ${raises.map(t => t / 100)} (cover ${cover / 100}, all-in ${L.maxTo / 100})`);
    if (cover < L.maxTo && street > 0 && custom < 40) {
      // a custom size between what can be matched and the stack: graded as the all-in option, not a new row
      custom++;
      const E = PT.evaluate(G, h, { mode: 'fast' }), n = E.opts.length, to = Math.round((cover + L.maxTo) / 2);
      const g = PT.grade(G, h, E, { kind: 'raise', to });
      if (E.opts.length !== n || E.opts[g.idx].to !== L.maxTo) customBad.push(`#${seed}: raise to ${to / 100} graded as ${E.opts[g.idx].label}`);
    }
  }
  console.log(`   ${decisions} decisions with a raise, ${covering} where the hero covers every opponent, ${custom} custom sizes tried`);
  ok(decisions >= 300 && covering >= 40, `enough spots: ${decisions} decisions, ${covering} with the hero covering everyone`);
  ok(bad.length === 0, `options hold one all-in and no size at 90% or more of what can be matched${bad.length ? ': ' + bad.slice(0, 3).join('; ') : ''}`);
  ok(customBad.length === 0, `a custom size beyond what can be matched is graded as the all-in (${custom} tried)${customBad.length ? ': ' + customBad.slice(0, 3).join('; ') : ''}`);
  // the accuracy run's spot (docs/accuracy/t_accuracy.json): R19.1 and R30.7 were both the opponent's 19.1bb all-in
  // (the bots' play decides the spot a seed deals; if it no longer deals that one, the general check above covers it)
  const G = SP.spotAt(3, 3041784678, { format: 'mtt', stage: 'bubble', tableSize: 9 });
  const opts = G ? PT.heroOptions(G, G.hero).map(o => o.kind === 'raise' ? 'R' + (o.to / 100).toFixed(1) : o.kind) : [];
  if (G && PT.coverTo(G, G.hero) === 1910 && PT.legal(G, G.hero).maxTo === 3070) ok(opts.join(' ') === 'check R12.6 R30.7', `#3041784678 river: options ${opts.join(' ')} (were check R12.6 R19.1 R30.7)`);
  else console.log(`   #3041784678 now deals another spot (options ${opts.join(' ')}); the check above covers it`);
}

/* ---------- 2. the exact preflop equity table ---------- */
console.log('\n== 2 the preflop equity table is the exact one ==');
{
  const J = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'accuracy', 'exact_preflop_equity.json'), 'utf8'));
  let worst = 0, anti = 0, diag = 0;
  for (let a = 0; a < 169; a++) for (let b = 0; b < 169; b++) {
    worst = Math.max(worst, Math.abs(PT.eqClass(a, b) - J.eq[a * 169 + b]));
    anti = Math.max(anti, Math.abs(PT.eqClass(a, b) + PT.eqClass(b, a) - 1));
    if (a === b) diag = Math.max(diag, Math.abs(PT.eqClass(a, a) - 0.5));
  }
  ok(worst <= 0.5 / 65535 + 1e-7, `every matchup within half a step of the exact enumeration: worst ${worst.toExponential(2)} (limit ${(0.5 / 65535 + 1e-7).toExponential(2)})`);
  ok(anti <= 1e-6 && diag === 0, `A vs B + B vs A = 1 (worst ${anti.toExponential(1)}), a class against itself 1/2`);
  const size = fs.statSync(path.join(JS, 'eqdata.js')).size;
  ok(size <= 38400, `eqdata.js is ${size} bytes (the Monte Carlo table it replaced: 38,305)`);
  const AA = PT.classOf(PT.parseCards('As')[0], PT.parseCards('Ah')[0]), KK = PT.classOf(PT.parseCards('Ks')[0], PT.parseCards('Kh')[0]);
  ok(Math.abs(PT.eqClass(AA, KK) - 0.8195) < 0.0005, `AA against KK: ${(100 * PT.eqClass(AA, KK)).toFixed(2)}% (exact 81.95%)`);
}

/* ---------- 3. the vs. Table equity ---------- */
console.log('\n== 3 the equity quoted in the vs. Table view ==');
{
  /* the lookahead's multiway rule (evaluate.js multiEquity), enumerated in full with no pruning: on each river card,
     each opponent's chance to be beaten and to tie over its live combos, combined over the opponents with the number
     tied (1/(m+1) when tying m), averaged over the river cards */
  function turnEqMulti(G, ws) {
    const hero = G.players[G.hero].hand, board = G.board, dead = new Uint8Array(52);
    dead[hero[0]] = dead[hero[1]] = 1; for (const c of board) dead[c] = 1;
    let s = 0, n = 0;
    for (let c = 0; c < 52; c++) {
      if (dead[c]) continue;
      const B = board.concat([c]), x = PT.eval2b(hero[0], hero[1], B);
      let f = [1], live = true;
      for (const w of ws) {
        let tw = 0, ww = 0, wt = 0;
        for (let k = 0; k < PT.NC; k++) {
          const a = PT.CA[k], b = PT.CB[k];
          if (!w[k] || dead[a] || dead[b] || a === c || b === c) continue;
          const y = PT.eval2b(a, b, B); tw += w[k]; if (x > y) ww += w[k]; else if (x === y) wt += w[k];
        }
        if (!(tw > 0)) { live = false; break; }
        const nf = new Array(f.length + 1).fill(0);
        f.forEach((p, m) => { nf[m] += p * ww / tw; nf[m + 1] += p * wt / tw; });
        f = nf;
      }
      if (!live) continue;
      s += f.reduce((e, p, m) => e + p / (m + 1), 0); n++;
    }
    return s / n;
  }
  // lookahead: multiway turn spots from natural deals against calling stations; the equity quoted is against all the
  // opponents' ranges together (the rule above)
  const looks = [];
  for (let i = 0; i < 160 && looks.length < 6; i++) {
    const seed = (93000 + i * 0x9E3779B1) >>> 0;
    const G = SP.naturalAt(2, seed, { format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false, villainType: 'station' });
    if (!G || SP.nLive(G) < 3) continue;
    const E = PT.evaluate(G, G.hero, {});
    if (E.method !== 'Lookahead' || !E.asms.includes('act')) continue;
    const opp = []; for (let j = 0; j < G.n; j++) if (j !== G.hero && !G.players[j].folded) opp.push(j);
    const act = turnEqMulti(G, opp.map(j => G.trk.act[j] || G.trk.base[j])), base = turnEqMulti(G, opp.map(j => G.trk.base[j]));
    looks.push({ seed, n: SP.nLive(G), E, act, base });
  }
  const worstL = Math.max(0, ...looks.map(l => Math.max(Math.abs(l.E.eqAct - l.act), Math.abs(l.E.eqNow - l.base))));
  console.log(looks.map(l => `   #${l.seed} (${l.n} players): balanced ${(100 * l.E.eqNow).toFixed(2)}% (enumerated ${(100 * l.base).toFixed(2)}%), vs. Table ${(100 * l.E.eqAct).toFixed(2)}% (enumerated ${(100 * l.act).toFixed(2)}%)`).join('\n'));
  // combos under 0.2% of a range's top weight are left out of the engine's equities (evaluate.js comboEquities)
  ok(looks.length >= 4 && worstL <= 1e-3, `lookahead, ${looks.length} multiway turn spots against calling stations: both equities match the enumeration against the ranges they name (worst ${worstL.toExponential(1)}, limit 1e-3)`);
  ok(looks.some(l => Math.abs(l.E.eqAct - l.E.eqNow) > 5e-3), 'the vs. Table equity is its own number (it differs from the balanced one in at least one spot)');
  let same = null, river = null;
  for (let i = 0; i < 400 && !river; i++) {
    const seed = (93000 + i * 0x9E3779B1) >>> 0;
    const R = SP.spotAt(3, seed, { format: 'cash', tableSize: 2, depth: 100, stage: 'chip', ante: false, villainType: 'maniac' });
    if (R && SP.nLive(R) === 2) { const E = PT.evaluate(R, R.hero, {}); if (E.method === 'River CFR' && E.res.act && (E.cfr.br || E.cfr.lock)) river = { E, seed }; }
  }
  ok(!!river && Number.isFinite(river.E.eqAct) && river.E.eqAct >= 0 && river.E.eqAct <= 1,
    `River CFR against a ${river && (river.E.cfr.br || river.E.cfr.lock).type} (#${river && river.seed}): balanced ${river ? (100 * river.E.eqNow).toFixed(1) : '?'}%, vs. Table ${river ? (100 * river.E.eqAct).toFixed(1) : '?'}%`);
  // balanced opponents: no vs. Table view, so no separate equity
  for (let i = 0; i < 200 && !same; i++) {
    const seed = (94000 + i * 0x9E3779B1) >>> 0, G = SP.spotAt(1, seed, { format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false, villainType: 'reg' });
    if (G) same = { E: PT.evaluate(G, G.hero, {}), seed };
  }
  ok(!!same && !same.E.asms.includes('act') && same.E.eqAct == null, `balanced opponents (#${same && same.seed}): no vs. Table rows and no second equity`);
}

/* ---------- 4. multiway equity: the tie-count recursion ---------- */
console.log('\n== 4 multiway equity: multiEquity against a brute force ==');
{
  let seed = 12345; const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; };
  let worst = 0, cases = 0, hu = 0;
  for (const k of [1, 3, 4]) for (let t = 0; t < 40; t++) {
    const R = 1 + Math.floor(rnd() * 5), lists = [], out = [], opps = [];
    for (let j = 0; j < k; j++) {
      const L = []; while (L.length < 6) { const c = Math.floor(rnd() * PT.NC); if (!L.includes(c)) L.push(c); }
      const O = new Uint8Array(R * L.length); for (let i = 0; i < O.length; i++) O[i] = Math.floor(rnd() * 4);
      for (let r = 0; r < R; r++) O[r * L.length] = Math.floor(rnd() * 3); // every runout keeps a live combo
      const w = new Float32Array(PT.NC); for (const c of L) w[c] = rnd() < 0.15 ? 0 : 0.05 + rnd(); w[L[0]] = 0.5 + rnd();
      lists.push(L); out.push(O); opps.push({ vi: j, w, q: t % 3 === 0 ? 1 : rnd() });
    }
    const got = PT.multiEquity({ R, lists, out }, opps);
    let sum = 0;
    for (let r = 0; r < R; r++) {
      // each opponent: not in the pot, beaten, tied, ahead
      const P = opps.map((o, j) => {
        const L = lists[j], O = out[j]; let tw = 0, pw = 0, pt = 0;
        L.forEach((c, p) => { const x = o.w[c], cd = O[r * L.length + p]; if (cd === 3 || !x) return; tw += x; if (cd === 0) pw += x; else if (cd === 1) pt += x; });
        return [1 - o.q, o.q * pw / tw, o.q * pt / tw, o.q * (1 - (pw + pt) / tw)];
      });
      for (let m = 0; m < 4 ** k; m++) {
        let p = 1, ties = 0, lost = false;
        for (let j = 0, x = m; j < k; j++, x = Math.floor(x / 4)) { const s = x % 4; p *= P[j][s]; if (s === 2) ties++; if (s === 3) lost = true; }
        if (!lost) sum += p / (1 + ties) / R;
      }
    }
    worst = Math.max(worst, Math.abs(got - sum)); cases++;
    if (k === 1 && opps[0].q === 1) {
      const o = opps[0]; let s2 = 0;
      for (let r = 0; r < R; r++) { let tw = 0, v = 0; lists[0].forEach((c, p) => { const x = o.w[c], cd = out[0][r * 6 + p]; if (cd === 3 || !x) return; tw += x; v += x * (cd === 0 ? 1 : cd === 1 ? 0.5 : 0); }); s2 += v / tw / R; }
      worst = Math.max(worst, Math.abs(got - s2)); hu++;
    }
  }
  ok(worst < 1e-12, `multiEquity against the brute force on ${cases} made-up spots (1, 3 and 4 opponents, some of whom may fold; ${hu} heads-up against the plain equity): worst |Δ| ${worst.toExponential(1)}`);
}

/* ---------- 5. deep preflop jams and multiway preflop equity ---------- */
console.log('== 5 deep preflop jams and multiway preflop equity ==');
{
  // the reported spot: seats UTG..BB, UTG/UTG+1/LJ calling stations limp, MP and HJ fold, the hero acts in the CO
  const TYPES = ['station', 'station', 'station', 'station', 'nit', 'hero', 'reg', 'nit', 'maniac'], ST = [160.6, 100, 107.4, 100, 114.3, 107, 112.7, 100, 139.9];
  const spot = cards => {
    const G = PT.createHand({ format: 'cash', heroCards: PT.parseCards(cards), rake: null }, TYPES.map((t, i) => ({ name: 'P' + i, type: t, stack: Math.round(ST[i] * 100) })));
    PT.dealHoles(G);
    ['call', 'call', 'fold', 'call', 'fold'].forEach((k, i) => PT.act(G, i, k, 0));
    return G;
  };
  const rows = cards => {
    const G = spot(cards), E = PT.evaluate(G, 5, { mode: 'fast' }), at = k => E.opts.findIndex(o => o.kind === k && (k !== 'raise' || o.to === PT.legal(G, 5).maxTo));
    return { G, E, fold: at('fold'), call: at('call'), jam: at('raise') };
  };
  PT.seed(4242);
  const T = rows('Td5d'), b = T.E.res.base, a = T.E.res.act;
  ok(T.G.toAct === 5 && T.E.opts[T.jam].to === 10700, `the spot deals as reported: CO to act, all-in ${T.E.opts[T.jam].to / 100}bb`);
  ok(b[T.jam].ev < b[T.fold].ev - 1, `T5s: the jam loses against folding, balanced view (${b[T.jam].ev.toFixed(2)}bb, was +0.92)`);
  ok(a && a[T.jam].ev < a[T.fold].ev - 1, `T5s: the jam loses against folding, vs. Table (${a ? a[T.jam].ev.toFixed(2) : '-'}bb, was +1.52)`);
  // a pure bluff (PF.airEq equity) jamming 107bb into 4.5bb breaks even when everyone folds f* of the time
  const risk = 10700, pot0 = 450, potF = pot0 + 2 * risk, eB = PT.PF.airEq, fStar = (risk - eB * potF) / (pot0 + risk - eB * potF);
  ok(b[T.jam].pAllFold <= fStar + 0.01, `the players left fold to the jam ${(100 * b[T.jam].pAllFold).toFixed(1)}% of the time, at most f* = ${(100 * fStar).toFixed(1)}% (was 95.1%)`);
  const best = b.reduce((m, r, i) => r.ev > b[m].ev ? i : m, 0);
  ok(T.E.opts[best].kind !== 'raise' || T.E.opts[best].to !== 10700, `T5s: the best option is no longer the jam (${T.E.opts[best].label})`);
  ok(T.E.eqNow > 0.09 && T.E.eqNow < 0.2, `T5s: equity against the six players left ${(100 * T.E.eqNow).toFixed(1)}% (was 0.6%: the product of heads-up equities)`);
  ok(b[T.call].share > 0.12, `T5s: the limp's equity when the pot is contested ${(100 * b[T.call].share).toFixed(1)}% (was 2.3%)`);
  const AA = rows('AhAs'), J = rows('7h2c');
  ok(AA.E.res.base[AA.jam].ev > 3, `AA still jams for profit (${AA.E.res.base[AA.jam].ev.toFixed(2)}bb)`);
  ok(J.E.res.base[J.jam].ev < 0 && J.E.res.base[J.call].ev < 0, `72o: neither the jam (${J.E.res.base[J.jam].ev.toFixed(2)}bb) nor the limp (${J.E.res.base[J.call].ev.toFixed(2)}bb) beats folding (the jam was +0.39)`);

  // preMultiEquity against an independent sampler: every opponent in (q = 1), plain equity, fresh shuffles
  const G = T.G, hero = G.players[5].hand, cls = PT.classOf(hero[0], hero[1]), av = PT.availCounts(hero[0], hero[1]);
  const vis = G.players.filter(q => q.i !== 5 && !q.folded).map(q => q.i);
  const opps = vis.map(j => ({ w: G.trk.base[j], e: PT.eqComboVsRange(cls, av, G.trk.base[j]), q: 1 }));
  const got = PT.preMultiEquity(hero, opps);
  let st = 12345; const rnd = () => { st = (Math.imul(st, 1103515245) + 12345) >>> 0; return st / 4294967296; };
  const combos = [];
  for (const o of opps) { const l = []; for (let k = 0; k < PT.NC; k++) { const w = o.w[PT.CCL[k]]; if (w > 0) l.push([k, w]); } let t = 0; const cum = l.map(x => (t += x[1])); combos.push({ l, cum, t }); }
  let sum = 0, n = 0;
  const N = 40000, used = new Uint8Array(52);
  while (n < N) {
    used.fill(0); used[hero[0]] = used[hero[1]] = 1;
    const hs = []; let okD = true;
    for (const c of combos) {
      const r = rnd() * c.t; let lo = 0, hi = c.cum.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (c.cum[m] > r) hi = m; else lo = m + 1; }
      const k = c.l[lo][0], x = PT.CA[k], y = PT.CB[k];
      if (used[x] || used[y]) { okD = false; break; } // rejection: start the whole deal over (unbiased)
      used[x] = used[y] = 1; hs.push([x, y]);
    }
    if (!okD) continue;
    const bd = []; while (bd.length < 5) { const c = (rnd() * 52) | 0; if (!used[c]) { used[c] = 1; bd.push(c); } }
    const me = PT.eval2b(hero[0], hero[1], bd); let ties = 0, lost = false;
    for (const [x, y] of hs) { const v = PT.eval2b(x, y, bd); if (v > me) { lost = true; break; } if (v === me) ties++; }
    sum += lost ? 0 : 1 / (ties + 1); n++;
  }
  const ref = sum / n;
  ok(Math.abs(got - ref) < 0.015, `preMultiEquity, T5s against the six players left: ${(100 * got).toFixed(2)}% against an independent sampler's ${(100 * ref).toFixed(2)}% (${N} deals)`);
  // callers that may fold, each adding chips: the pot-weighted equity against an independent sampler that draws who is in (each with its own chance q), then the callers' hands together (card removal among them), and a board
  {
    const qs = [0.7, 0.35, 0.5, 0.25, 0.6, 0.15], cs = [300, 900, 200, 1500, 400, 2500], pot0 = 450;
    const op = opps.map((o, i) => Object.assign({}, o, { q: qs[i], c: cs[i] }));
    const g2 = PT.preMultiEquity(hero, op, pot0);
    let st2 = 777; const r2 = () => { st2 = (Math.imul(st2, 1103515245) + 12345) >>> 0; return st2 / 4294967296; };
    // a caller's hand is drawn among the combos the hero's cards leave (q is the share of those that call)
    const combos2 = combos.map(c => { const l = c.l.filter(([k]) => ![hero[0], hero[1]].some(x => PT.CA[k] === x || PT.CB[k] === x)); let t = 0; return { l, cum: l.map(x => (t += x[1])), t }; });
    const used2 = new Uint8Array(52); let wEq = 0, wPot = 0, none = 0, tot = 0;
    // who is in is drawn by q (each caller's own chance, as combine() takes them); then the callers' hands together, redrawn as a whole whenever two share a card
    while (tot < 60000) {
      const S = []; for (let i = 0; i < op.length; i++) if (r2() < qs[i]) S.push(i);
      tot++;
      if (!S.length) { none++; continue; }
      let hs = null, pot = pot0;
      for (let at = 0; at < 500 && !hs; at++) {
        used2.fill(0); used2[hero[0]] = used2[hero[1]] = 1;
        const h = []; let okH = true;
        for (const i of S) {
          const c = combos2[i], r = r2() * c.t; let lo = 0, hi = c.cum.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (c.cum[m] > r) hi = m; else lo = m + 1; }
          const k = c.l[lo][0], x = PT.CA[k], y = PT.CB[k];
          if (used2[x] || used2[y]) { okH = false; break; }
          used2[x] = used2[y] = 1; h.push([x, y]);
        }
        if (okH) hs = h;
      }
      if (!hs) { tot--; continue; }
      for (const i of S) pot += cs[i];
      const bd = []; while (bd.length < 5) { const c = (r2() * 52) | 0; if (!used2[c]) { used2[c] = 1; bd.push(c); } }
      const me = PT.eval2b(hero[0], hero[1], bd); let ties = 0, lost = false;
      for (const [x, y] of hs) { const v = PT.eval2b(x, y, bd); if (v > me) { lost = true; break; } if (v === me) ties++; }
      wEq += lost ? 0 : pot / (ties + 1); wPot += pot;
    }
    const P0 = none / tot, ref2 = P0 + (1 - P0) * wEq / wPot;
    ok(Math.abs(g2 - ref2) < 0.012, `preMultiEquity with callers who may fold and add chips: ${(100 * g2).toFixed(2)}% against an independent sampler's ${(100 * ref2).toFixed(2)}% (60000 deals)`);
  }
  // heads-up, and with at most one opponent able to be in, it is exact
  const one = PT.preMultiEquity(hero, [opps[0]]), mix = PT.preMultiEquity(hero, [Object.assign({}, opps[0], { q: 0.3 }), Object.assign({}, opps[1], { q: 0 })]);
  ok(Math.abs(one - opps[0].e) < 1e-12 && Math.abs(mix - (0.7 + 0.3 * opps[0].e)) < 1e-12, `one opponent: the exact heads-up equity (${(100 * one).toFixed(2)}%), and 0.7 + 0.3·e when only one may call`);
  // pot weighting: two callers who each add c chips; with q = 1 for both the pot is the same in every deal, so the result is the plain equity
  const pw = PT.preMultiEquity(hero, opps.slice(0, 2).map(o => Object.assign({}, o, { c: 500 })), 450), pl = PT.preMultiEquity(hero, opps.slice(0, 2));
  ok(Math.abs(pw - pl) < 1e-12, `a fixed pot weighs nothing: ${(100 * pw).toFixed(3)}% both ways`);
  // ranges too tight to share out (six opponents on aces with the hero holding one): no hang, null or a number in [0, 1]
  const aces = new Float32Array(169); aces[0] = 1;
  const t0 = Date.now(), tight = PT.preMultiEquity(hero, Array.from({ length: 6 }, () => ({ w: aces, e: 0.2, q: 0.5, c: 100 })), 450);
  ok((tight === null || (tight >= 0 && tight <= 1)) && Date.now() - t0 < 2000, `six opponents on aces only: ${tight === null ? 'null' : tight.toFixed(3)} in ${Date.now() - t0} ms`);
  // reproducible, and the game's random stream is untouched
  PT.seed(99); const r0 = PT.rngState(), e1 = PT.preMultiEquity(hero, opps), r1 = PT.rngState(), e2 = PT.preMultiEquity(hero, opps);
  ok(e1 === e2 && r0 === r1, 'the same deals every time, and PT.rnd() is not drawn from');
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('Failed:\n  ' + failed.join('\n  ')); process.exit(1); }
