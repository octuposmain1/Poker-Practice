/* Checks for the accuracy roadmap's Phase 1 fixes (docs/accuracy/README.md).
   Usage: node tests/t_fixes.js
     1 equivalent all-ins: a raise to what the biggest opponent stack can match, or more, plays exactly like the all-in
       (the rest comes back), so the hero's options hold at most one such raise; a custom size beyond it is graded as the
       all-in; and the spot from the accuracy run where two such options showed (#3041784678) now has one
     2 the preflop equity table (eqdata.js): the exact enumeration's values (docs/accuracy/exact_preflop_equity.json)
       to within half a 1/65535 step, A vs B + B vs A = 1, a class against itself 1/2, and no bigger than before
     3 the equity the grade quotes in the vs. Table view: against the opponents' real ranges (on multiway turns, checked
       against a full enumeration), on the lookahead and on
       River CFR with a style lock, and equal to the balanced one when the table plays balanced
   The re-root threshold has its own measurement, tests/t_reroot.js. Exit code 1 if anything fails. */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const ROOT = path.resolve(__dirname, '..'), JS = path.join(ROOT, 'public', 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'session', 'runs'];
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
  /* the hero's turn equity against one opponent's range w, by enumerating every river card (exact, no pruning) */
  function turnEq(G, w) {
    const hero = G.players[G.hero].hand, board = G.board, dead = new Uint8Array(52);
    dead[hero[0]] = dead[hero[1]] = 1; for (const c of board) dead[c] = 1;
    let s = 0, t = 0;
    for (let k = 0; k < PT.NC; k++) {
      const a = PT.CA[k], b = PT.CB[k];
      if (!w[k] || dead[a] || dead[b]) continue;
      let e = 0, n = 0;
      for (let c = 0; c < 52; c++) {
        if (dead[c] || c === a || c === b) continue;
        const B = board.concat([c]), x = PT.eval2b(hero[0], hero[1], B), y = PT.eval2b(a, b, B);
        e += x > y ? 1 : x === y ? 0.5 : 0; n++;
      }
      s += w[k] * e / n; t += w[k];
    }
    return s / t;
  }
  // lookahead: multiway turn spots from natural deals against calling stations; the equity quoted is the product of
  // the heads-up equities against each opponent's range (the lookahead's multiway rule), here enumerated in full
  const looks = [];
  for (let i = 0; i < 160 && looks.length < 6; i++) {
    const seed = (93000 + i * 0x9E3779B1) >>> 0;
    const G = SP.naturalAt(2, seed, { format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false, villainType: 'station' });
    if (!G || SP.nLive(G) < 3) continue;
    const E = PT.evaluate(G, G.hero, {});
    if (E.method !== 'Lookahead' || !E.asms.includes('act')) continue;
    let act = 1, base = 1;
    for (let j = 0; j < G.n; j++) if (j !== G.hero && !G.players[j].folded) { act *= turnEq(G, G.trk.act[j] || G.trk.base[j]); base *= turnEq(G, G.trk.base[j]); }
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
    if (R && SP.nLive(R) === 2) { const E = PT.evaluate(R, R.hero, {}); if (E.method === 'River CFR' && E.res.act && E.cfr.lock) river = { E, seed }; }
  }
  ok(!!river && Number.isFinite(river.E.eqAct) && river.E.eqAct >= 0 && river.E.eqAct <= 1,
    `River CFR with a ${river && river.E.cfr.lock.type} lock (#${river && river.seed}): balanced ${river ? (100 * river.E.eqNow).toFixed(1) : '?'}%, vs. Table ${river ? (100 * river.E.eqAct).toFixed(1) : '?'}%`);
  // balanced opponents: no vs. Table view, so no separate equity
  for (let i = 0; i < 200 && !same; i++) {
    const seed = (94000 + i * 0x9E3779B1) >>> 0, G = SP.spotAt(1, seed, { format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false, villainType: 'reg' });
    if (G) same = { E: PT.evaluate(G, G.hero, {}), seed };
  }
  ok(!!same && !same.E.asms.includes('act') && same.E.eqAct == null, `balanced opponents (#${same && same.seed}): no vs. Table rows and no second equity`);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('Failed:\n  ' + failed.join('\n  ')); process.exit(1); }
