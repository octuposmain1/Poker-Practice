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

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('Failed:\n  ' + failed.join('\n  ')); process.exit(1); }
