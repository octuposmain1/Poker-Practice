/* The vs. Table grade on heads-up turns and rivers (C10): the exact best response to the opponent as the game plays it
   (table_br.js), and where the grades use it.
   Usage: node tests/t_table.js [sections: all | comma list of 1-5]
     1 the river equity read the bots' policies use (strategy.js eqVsRangePost): one pass up the hands against a plain
       double loop over the same samples
     2 the best response against the game itself: thousands of hands dealt from the opponent's tracked range and played
       out by the game's own bots and settlement. With a hero who only checks and calls after the decision, on rivers
       and turns, with rake, every option's average must match its EV; with a hero who plays the best response at each
       of its decisions too
     3 the numbers: never worth less than the passive hero; skipping near-zero branches (BR_BUDGET.minShare) barely moves
       an EV; the equity is the enumerated one; ICM spots give finite EVs and prize equities; refusals
     4 the grades: River CFR and Exact turn take their vs. Table rows from it, the balanced rows stay as they were; no
       rows against a regular; the style lock when it is missing or out of time
     5 big bets: the loose styles (TYPES.over) answer bets up to the pot exactly as without the rule, call less and less
       beyond it, still more than a regular does, and keep paying with strong hands
   Exit code 1 if anything fails. */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const args = process.argv.slice(2);
const SECT = args[0] && args[0] !== 'all' ? new Set(args[0].split(',')) : null;
const want = k => !SECT || SECT.has(String(k));
const ROOT = path.resolve(__dirname, '..'), PUB = path.join(ROOT, 'public'), JS = path.join(PUB, 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'wasm_solver'];
const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, URL }; ctx.globalThis = ctx; vm.createContext(ctx);
for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
const PT = ctx.PT; PT.initStrategy();
const ST = require(path.join(PUB, 'pkg-st', 'solver_wasm.js'));
ST.initSync({ module: fs.readFileSync(path.join(PUB, 'pkg-st', 'solver_wasm_bg.wasm')) });
PT.wasmUse(ST, 'st', 1); PT.wasmWarm();
const SP = require('./lib/spots.js')(PT);
const BB = 100, T0 = Date.now();
let pass = 0, fail = 0; const failed = [];
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const f2 = x => x.toFixed(2), maxOf = a => a.reduce((m, x) => Math.max(m, x), 0);
const cards = a => a.map(PT.cardStr).join('');
const oppOf = G => G.players.find(p => p.i !== G.hero && !p.folded);
/* n heads-up spots on street against one style */
function spots(street, n, type, opt, seed0) {
  const out = [];
  for (let i = 0; out.length < n && i < 400; i++) {
    const seed = (seed0 + i * 0x9E3779B1) >>> 0;
    const G = SP.spotAt(street, seed, Object.assign({ format: 'cash', tableSize: 2, depth: 100, stage: 'chip', ante: false, villainType: type }, opt));
    if (G && SP.nLive(G) === 2 && (type === 'reg' || G.trk.act[oppOf(G).i])) out.push({ G, seed, type });
  }
  return out;
}
const tag = s => `#${s.seed} ${s.type} ${cards(s.G.board)} ${cards(s.G.players[s.G.hero].hand)}`;
const raw = { maxMs: 1e9, minShare: 0 };

if (want(1)) {
  console.log('== 1 the river equity read ==');
  let worst = 0, n = 0;
  for (const type of ['station', 'nit', 'maniac']) for (const s of spots(3, 4, type, {}, 11000)) {
    const G = s.G, bi = PT.boardInfo(G.board), v = oppOf(G).i, oppW = PT.rangeOf(G, v, 'act'), w = G.trk.base[G.hero];
    for (const rng of [null, w]) {
      const got = PT.eqVsRangePost(bi, rng, oppW), K = [];
      let mx = 0; for (const k of bi.live) mx = Math.max(mx, oppW[k]);
      for (const k of bi.live) if (oppW[k] > mx * 0.01) K.push(k);
      const step = Math.max(1, Math.ceil(K.length / 220));
      for (const k of bi.live) {
        if (rng && !(rng[k] > 0)) continue;
        let a = 0, t = 0;
        for (let m = k % step; m < K.length; m += step) {
          const j = K[m]; if ([PT.CA[j], PT.CB[j]].some(c => c === PT.CA[k] || c === PT.CB[k])) continue;
          t += oppW[j]; a += oppW[j] * (bi.score[k] > bi.score[j] ? 1 : bi.score[k] === bi.score[j] ? 0.5 : 0);
        }
        worst = Math.max(worst, Math.abs(got[k] - (t > 0 ? a / t : 0.5))); n++;
      }
    }
  }
  ok(n > 5000 && worst < 1e-6, `1 ${n} equities on 12 rivers match the double loop (worst difference ${worst.toExponential(1)})`);
}

/* The game played n times from decision G: the opponent's hand dealt from its tracked range, the hero takes option o,
   then passive (check or call) or the best response at each decision; the bots, the tracking and the settlement are the
   game's. A state depends on the actions and the river card, not on the opponent's hand, so each is played once and
   kept; the hand is put in for the bot's decisions and for the action that ends the hand. Returns the hero's average
   result in bb (folding now is 0) and its standard error. */
function simulate(G, o, n, active, seed) {
  const h = G.hero, v = oppOf(G).i, hand = G.players[h].hand, w = PT.rangeOf(G, v, 'act'), K = [], cum = [];
  const dead = new Set([...G.board, ...hand]); let t = 0;
  for (let k = 0; k < PT.NC; k++) if (w[k] > 0 && !dead.has(PT.CA[k]) && !dead.has(PT.CB[k])) { t += w[k]; K.push(k); cum.push(t); }
  const plan = new Map(), start = G.players[h].stack;
  const later = g => {
    if (!active) return PT.legal(g, h).toCall > 0 ? { kind: 'call' } : { kind: 'check' };
    const key = g.board.join() + '|' + g.history.slice(G.history.length).map(a => `${a.i}${a.kind}${a.to}`).join();
    let x = plan.get(key);
    if (!x) { const os = PT.heroOptions(g, h, PT.BR_LATER), R = PT.tableBR(g, h, os, { maxMs: 1e9 }); plan.set(key, x = os[R.best]); }
    return x;
  };
  const states = new Map(), G1 = structuredClone(G); G1.phase = 'live'; G1.dealt = true;
  // the state after an action, from the kept one when the hand goes on
  const next = (g, i, a, key, two) => {
    const k2 = key + '|' + i + a.kind + (a.to || 0); let x = states.get(k2);
    if (!x) { x = structuredClone(g); x.players[v].hand = two; PT.act(x, i, a.kind, a.to || 0); if (!x.over) states.set(k2, x); }
    return [x, k2];
  };
  PT.seed(seed);
  let s = 0, s2 = 0;
  for (let i = 0; i < n; i++) {
    const x = PT.rnd() * t; let lo = 0, hi = K.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] > x) hi = m; else lo = m + 1; }
    const two = [PT.CA[K[lo]], PT.CB[K[lo]]]; let key = '', g = G1;
    if (G.board.length === 4) { // the river card, off both hands and the board
      let c; do c = PT.rint(52); while (dead.has(c) || two.includes(c));
      key = 'r' + c; g = states.get(key); if (!g) { g = structuredClone(G1); g.fixedBoard[4] = c; states.set(key, g); }
    }
    [g, key] = next(g, h, o, key, two);
    for (let q = 0; !g.over && q < 60; q++) {
      const i = g.toAct; let a;
      if (i === h) a = later(g); else { g.players[v].hand = two; a = PT.botDecide(g, i); }
      [g, key] = next(g, i, a, key, two);
    }
    const r = (g.players[h].stack - start) / BB; s += r; s2 += r * r;
  }
  const m = s / n; return { m, se: Math.sqrt(Math.max(s2 / n - m * m, 1e-9) / n) };
}

if (want(2)) {
  console.log('== 2 against the game ==');
  const RAKE = { rake: { pct: 0.05, cap: 3 } };
  const run = (name, list, n, active, pick) => {
    let z = 0, cnt = 0, worst = '';
    for (const s of list) {
      const os = PT.heroOptions(s.G, s.G.hero), R = PT.tableBR(s.G, s.G.hero, os, Object.assign({ passive: !active }, raw)), use = pick(os);
      for (const i of use) {
        const S = simulate(s.G, os[i], n, active, 500 + i), d = Math.abs(S.m - R.evs[i]) / Math.max(S.se, 0.01);
        cnt++; if (d > z) { z = d; worst = `${tag(s)} ${os[i].label}: EV ${f2(R.evs[i])}, played ${f2(S.m)} ± ${f2(S.se)}`; }
      }
    }
    console.log(`   ${((Date.now() - T0) / 1000).toFixed(0)}s`);
    ok(cnt > 0 && z < 4, `2 ${name}: ${cnt} options played ${n} times each, all within 4 standard errors (largest ${f2(z)}: ${worst})`);
  };
  const notFold = os => os.map((o, i) => i).filter(i => os[i].kind !== 'fold');
  const some = os => { const a = notFold(os); return [...new Set([a[0], a[a.length >> 1], a[a.length - 1]])]; };
  const of = (street, n, opt, seed) => ['station', 'nit', 'maniac'].flatMap(t => spots(street, n, t, opt, seed));
  run('rivers, a hero who then checks and calls', of(3, 2, {}, 21000), 2000, false, some);
  run('rivers with rake, the same hero', of(3, 1, RAKE, 22000), 2000, false, some);
  run('turns, the same hero', of(2, 1, {}, 23000), 2000, false, some);
  run('rivers, a hero who plays the best response', of(3, 2, {}, 24000), 2000, true, some);
  run('turns at 40bb, a hero who plays the best response', of(2, 1, { depth: 40 }, 25000), 2000, true, some);
}

if (want(3)) {
  console.log('== 3 the numbers ==');
  const list = ['station', 'nit', 'maniac'].flatMap(t => spots(3, 4, t, {}, 31000).concat(spots(2, 1, t, { depth: 40 }, 32000)));
  let below = 0, skip = 0, eqd = 0;
  for (const s of list) {
    const G = s.G, h = G.hero, os = PT.heroOptions(G, h), A = PT.tableBR(G, h, os, raw), P = PT.tableBR(G, h, os, Object.assign({ passive: true }, raw)), B = PT.tableBR(G, h, os, { maxMs: 1e9 });
    below = Math.max(below, ...A.evs.map((e, i) => P.evs[i] - e)); skip = Math.max(skip, ...A.evs.map((e, i) => Math.abs(B.evs[i] - e)));
    const w = PT.rangeOf(G, oppOf(G).i, 'act'), hand = G.players[h].hand, used = new Set([...G.board, ...hand]); let a = 0, t = 0;
    for (const full of G.street === 3 ? [G.board] : [...Array(52).keys()].filter(c => !used.has(c)).map(c => [...G.board, c])) {
      const u = new Set([...full, ...hand]), hs = PT.eval2b(hand[0], hand[1], full);
      for (let k = 0; k < PT.NC; k++) { const x = w[k]; if (!x || u.has(PT.CA[k]) || u.has(PT.CB[k])) continue; const vs = PT.eval2b(PT.CA[k], PT.CB[k], full); t += x; a += x * (hs > vs ? 1 : hs === vs ? 0.5 : 0); }
    }
    eqd = Math.max(eqd, Math.abs(A.eq - a / t));
  }
  ok(below < 1e-6, `3 ${list.length} spots: no option worth less than with a passive hero (at most ${below.toExponential(1)}bb)`);
  ok(skip < 0.1, `3 skipping branches under ${PT.BR_BUDGET.minShare} of the hands moves no option by more than 0.1bb (at most ${f2(skip)}bb)`);
  ok(eqd < 1e-6, `3 the equity is the enumerated one (at most ${eqd.toExponential(1)} off)`);
  const icm = ['station', 'nit', 'maniac'].flatMap(t => spots(3, 2, t, { format: 'mtt', tableSize: 6, stage: 'final' }, 33000)), R = icm.map(s => PT.tableBR(s.G, s.G.hero, PT.heroOptions(s.G, s.G.hero), { maxMs: 1e9 }));
  const total = s => s.G.prizes.reduce((a, b) => a + b, 0);
  ok(icm.length >= 4 && R.every((r, j) => !r.fail && r.evs.every(Number.isFinite) && r.pp.every(x => x >= 0 && x <= total(icm[j])) && r.evs.every((e, i) => Math.sign(Math.round((r.pp[i] - r.pp[r.best]) * 1e9)) <= 0)),
    `3 ${icm.length} final-table rivers: finite EVs, prize equities inside the prize pool, the best option best in both`);
  const G = list[0].G, os = PT.heroOptions(G, G.hero), flop = SP.spotAt(1, 41000, { format: 'cash', tableSize: 2, depth: 100, stage: 'chip', ante: false, villainType: 'station' });
  ok(/budget/.test(PT.tableBR(G, G.hero, os, { maxNodes: 1 }).fail || '') && !!flop && !!PT.tableBR(flop, flop.hero, [], {}).fail, '3 refuses a flop, and says when the budget ran out');
}

if (want(4)) {
  console.log('== 4 the grades ==');
  const DET = { maxMs: 1e9, maxIter: 200, target: 0, lockMs: 1e9 };
  let okR = 0, okB = 0, n = 0; const ms = [];
  const riv = ['station', 'nit', 'maniac'].flatMap(t => spots(3, 4, t, {}, 51000));
  for (const s of riv) {
    const G = s.G, h = G.hero, E = PT.evaluate(G, h, { budget: DET }), R = PT.tableBR(G, h, E.opts, { maxMs: 1e9 });
    n++; ms.push(E.cfr.br ? E.cfr.br.ms : 1e9);
    if (E.method === 'River CFR' && E.cfr.br && !E.cfr.lock && E.res.act.every((r, i) => r.ev === R.evs[i]) && E.eqAct === R.eq) okR++;
    const keep = PT.tableBR; PT.tableBR = null; const L = PT.evaluate(G, h, { budget: DET }); PT.tableBR = keep;
    // the lock's equity is against the range its own solve brings to the decision: the tracked one when the hero is first to act
    const first = !G.history.some(a => a.street === 3), eqOk = first ? Math.abs(L.eqAct - E.eqAct) < 1e-3 : L.eqAct > 0 && L.eqAct <= 1;
    if (L.cfr.lock && !L.cfr.br && JSON.stringify(L.res.base) === JSON.stringify(E.res.base) && eqOk) okB++;
  }
  ok(okR === n, `4 ${okR}/${n} river grades take their vs. Table rows and equity from the best response (at most ${maxOf(ms)} ms)`);
  ok(okB === n, `4 ${okB}/${n}: without it the style lock answers, with the same balanced rows (and the same equity when the hero is first to act)`);
  const keep = PT.tableBR; PT.tableBR = () => ({ fail: 'budget' }); const F = PT.evaluate(riv[0].G, riv[0].G.hero, { budget: DET }); PT.tableBR = keep;
  ok(!!F.cfr.lock && !F.cfr.br && F.res.act.length === F.opts.length, '4 out of time: the style lock answers');
  const reg = spots(3, 1, 'reg', {}, 52000)[0], Er = PT.evaluate(reg.G, reg.G.hero, { budget: DET });
  ok(!Er.res.act && !Er.cfr.br, '4 against a regular there are no vs. Table rows');
  const s = riv.find(x => PT.legal(x.G, x.G.hero).canRaise), E = PT.evaluate(s.G, s.G.hero, { budget: DET }), m0 = E.opts.length, L = PT.legal(s.G, s.G.hero), to = Math.round((L.minTo + PT.potOf(s.G) * 0.6) / 10) * 10, o = PT.evalCustom(s.G, s.G.hero, E, to);
  ok(E.opts.length === m0 + 1 && E.res.act.length === E.opts.length && !!E.cfr.br && Number.isFinite(E.res.act[E.opts.indexOf(o)].ev), `4 a custom size (${o.label}) gets its vs. Table row too`);
  const t = spots(2, 1, 'station', { depth: 40 }, 53000)[0], D = PT.evaluate(t.G, t.G.hero, { deep: true, budget: { maxMs: 1e9 } }), Q = PT.evaluate(t.G, t.G.hero, {}), RT = D.fail ? null : PT.tableBR(t.G, t.G.hero, D.opts, { maxMs: 1e9 });
  ok(!D.fail && D.method === 'Exact turn' && !!D.cfr.br && !D.cfr.lock && D.res.act.every((r, i) => r.ev === RT.evs[i]) && D.eqAct === RT.eq, `4 the final turn grade (${tag(t)}) takes them too${D.fail ? ': ' + D.fail : `, in ${D.cfr.br.ms} ms`}`);
  ok(Q.method === 'Street CFR' && !!Q.cfr.lock && !Q.cfr.br, '4 the quick turn grade keeps the style lock');
}
if (want(5)) {
  console.log('== 5 big bets ==');
  const F = [0.33, 1, 1.5, 3, 6];
  for (const type of ['station', 'maniac']) {
    const T = PT.TYPES[type], list = [3, 2].flatMap(st => spots(st, 25, type, {}, 61000)).filter(s => PT.legal(s.G, s.G.hero).toCall === 0 && s.G.players[s.G.hero].stack >= 6 * PT.potOf(s.G));
    let diff = 0; const all = F.map(() => 0), off = F.map(() => 0), reg = F.map(() => 0), str = F.map(() => [0, 0]);
    for (const { G } of list) {
      const h = G.hero, v = oppOf(G).i, bi = PT.boardInfo(G.board);
      F.forEach((f, j) => {
        const c = PT.hypoAct(G, h, 'raise', Math.round(f * PT.potOf(G))), w = PT.rangeOf(c, v, 'act'), on = PT.policyFor(c, v, 'act').p;
        const keep = T.over; T.over = 0; const without = PT.policyFor(c, v, 'act').p; T.over = keep;
        c.players[v].type = 'reg'; const r = PT.policyFor(c, v, 'act').p;
        let t = 0; for (const k of bi.live) t += w[k];
        for (const k of bi.live) {
          const x = w[k] / t, q = 1 - on[k * 3]; if (!x) continue;
          all[j] += x * q / list.length; off[j] += x * (1 - without[k * 3]) / list.length; reg[j] += x * (1 - r[k * 3]) / list.length;
          if (bi.ehs[k] >= 0.97) { str[j][0] += x * q; str[j][1] += x; }
          if (f <= 1) diff = Math.max(diff, Math.abs(on[k * 3] - without[k * 3]));
        }
      });
    }
    const p = a => a.map(x => (100 * x).toFixed(0) + '%').join(' '), S = str.map(x => x[0] / x[1]);
    console.log(`   ${type}, ${list.length} spots, bets of ${F.join(', ')} pots: continues ${p(all)} (without the rule ${p(off)}, a regular with the same range ${p(reg)}); strong hands ${p(S)}`);
    ok(list.length >= 10 && diff === 0, `5 ${type}: bets up to the pot are answered exactly as without the rule`);
    ok(all.every((x, j) => !j || x < all[j - 1]) && all[4] < off[4] - 0.02, `5 ${type}: calls less with every size, and less than without the rule against 6 pots`);
    ok(all.every((x, j) => x > reg[j]) && S.every(x => x > 0.8), `5 ${type}: still calls more than a regular at every size, and strong hands keep paying`);
  }
}
console.log(`\n${pass} passed, ${fail} failed (${((Date.now() - T0) / 1000).toFixed(1)}s)`);
if (fail) { for (const f of failed) console.log('  ' + f); process.exit(1); }
