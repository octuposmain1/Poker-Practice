/* The range handoff (B9): a heads-up solve's ranges carried to the next street (game.js offerHandoff, applyHandoff;
   evaluate.js E.handoff; worker.js; docs/accuracy, section 8 measures what it changes). The app hands on the exact
   turn solve's lines only; Street CFR's (PT.streetLines) drifted more than the trackers in section 8, so here they
   are built with PT.handoffOf, as section 8 builds them, and serve as the fixture for applying a handoff.
   Usage: node tests/t_handoff.js [sections: all | comma list of 1-4]
     1 Street CFR's lines (a flop and a turn): the quick grade hands nothing on; PT.handoffOf ties them to the
       decision; each line starts with one of the hero's options; a combo's reach is its weight in the solve's range
       times its bucket's share of the line
     2 applying a handoff: the next street starts from the line's reach (dead cards out, 1% of the trackers' range mixed in),
       trackers too; the 'act' ranges stay; a line the solve does not have, or another hand, keeps the trackers'; a
       later decision's handoff, then the exact turn's, goes first, and the next one is tried when its lines miss; once
       the street has begun, a better one still replaces the start (the trackers only before anyone acts); no handoff
       from a river, the fast engine or a multiway spot
     3 the exact turn's handoff: each line's reach is the solve's own along it, bit for bit, and PT.evaluate with deep
       hands it on
     4 the deep worker: a river request of the same hand is solved from the last exact turn solve's ranges, even though
       its copy of the hand was made before that solve came back
   Exit code 1 if anything fails. */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const args = process.argv.slice(2);
const SECT = args[0] && args[0] !== 'all' ? new Set(args[0].split(',')) : null;
const want = k => !SECT || SECT.has(String(k));
const ROOT = path.resolve(__dirname, '..'), PUB = path.join(ROOT, 'public'), JS = path.join(PUB, 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'wasm_solver'];
const ST = require(path.join(PUB, 'pkg-st', 'solver_wasm.js'));
ST.initSync({ module: fs.readFileSync(path.join(PUB, 'pkg-st', 'solver_wasm_bg.wasm')) });
const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, URL }; ctx.globalThis = ctx; vm.createContext(ctx);
for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
const PT = ctx.PT; PT.initStrategy(); PT.wasmUse(ST, 'st', 1); PT.wasmWarm();
const SP = require('./lib/spots.js')(PT);
const BB = 100, T0 = Date.now();
let pass = 0, fail = 0; const failed = [];
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const sleep = ms => new Promise(r => setTimeout(r, ms));
function spreadSpots(street, n, opt, base, keep) {
  const out = [];
  for (let i = 0; out.length < n && i < n * 200; i++) {
    const seed = (base + i * 0x9E3779B1) >>> 0, G = SP.spotAt(street, seed, typeof opt === 'function' ? opt(out.length) : opt);
    if (G && keep(G)) out.push({ G, seed });
  }
  return out;
}
const chipHU = G => SP.nLive(G) === 2 && !G.prizes && !!G.streetStart;
const cashOpt = k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false });
const lineName = L => L.path.map(a => a.kind + (a.kind === 'raise' ? ' ' + (a.to / BB).toFixed(1) : '')).join(', ');
const play = (G, path) => { for (const a of path) PT.act(G, a.i, a.kind, a.to); return G; };
const likely = H => H.lines.slice().sort((x, y) => y.m[0] * y.m[1] - x.m[0] * x.m[1]);
const dead = G => { const d = new Uint8Array(52); for (const c of G.board) d[c] = 1; return d; };
// the start range applyHandoff should give: the line's reach, dead cards out, HANDOFF_MIX of the trackers' range mixed in, largest weight 1
function mixOf(r, t, G) {
  const dd = dead(G), live = k => !dd[PT.CA[k]] && !dd[PT.CB[k]];
  let sr = 0, st = 0; for (let k = 0; k < PT.NC; k++) if (live(k)) { sr += r[k]; st += t[k]; }
  const w = new Float64Array(PT.NC); let mx = 0;
  for (let k = 0; k < PT.NC; k++) if (live(k)) { w[k] = (1 - PT.HANDOFF_MIX) * r[k] / sr + PT.HANDOFF_MIX * t[k] / st; mx = Math.max(mx, w[k]); }
  for (let k = 0; k < PT.NC; k++) w[k] /= mx;
  return w;
}
const maxDiff = (a, b) => { let d = 0; for (let k = 0; k < a.length; k++) d = Math.max(d, Math.abs(a[k] - b[k])); return d; };

const FLOP = spreadSpots(1, 1, cashOpt, 75000, chipHU)[0];
const TURN = spreadSpots(2, 8, cashOpt, 73000, chipHU).find(s => s.seed === 147999525) || spreadSpots(2, 1, cashOpt, 73000, chipHU)[0];

/* ---------- 1. Street CFR's lines ---------- */
const QUICK = {};
if (want(1) || want(2)) {
  console.log('== 1 Street CFR\'s lines ==');
  for (const [name, S] of [['flop', FLOP], ['turn', TURN]]) {
    const G = S.G, h = G.hero, E = PT.evaluate(G, h, {});
    const D = PT.streetDecision(G, h, 'base', E.opts.filter(o => o.kind === 'raise').map(o => o.to), {}), H = D ? PT.handoffOf(G, h, D.spec, PT.streetLines(D), 'Street CFR') : null;
    QUICK[name] = { G, h, E, H };
    const okFields = !!H && H.from === 'Street CFR' && H.street === G.street && H.at === G.history.length && H.key === PT.handoffKey(G.history) && H.hero.i === h &&
      H.seats[0] === G.streetStart.oop && H.seats[1] === G.streetStart.ip && H.lines.length > 0;
    const opt = a => E.opts.some(o => o.kind === a.kind && (a.kind !== 'raise' || Math.min(o.to, H.eff) === a.to));
    const starts = H && H.lines.every(L => L.path.length > 0 && L.path[0].i === h && opt(L.path[0]));
    const rng = D && D.rerooted ? [G.trk.base[H.seats[0]], G.trk.base[H.seats[1]]] : G.streetStart.base;
    let worst = 0;
    if (H) for (const L of H.lines) for (let q = 0; q < 2; q++) {
      let sr = 0, sw = 0; for (let k = 0; k < PT.NC; k++) { sr += L.r[q][k]; sw += rng[q][k]; }
      worst = Math.max(worst, Math.abs(sr / sw - L.m[q]) / L.m[q]);
    }
    const rare = H && H.lines.every(L => L.m[0] > PT.REROOT_SHARE && L.m[1] > PT.REROOT_SHARE);
    ok(okFields && starts && rare && worst < 0.02 && E.method === 'Street CFR' && E.handoff === null,
      `1 ${name} #${S.seed}: ${E.method} hands nothing on (E.handoff ${E.handoff === null ? 'null' : typeof E.handoff}); its ${H ? H.lines.length : 0} lines (the likeliest: ${H ? likely(H).slice(0, 2).map(L => `${lineName(L)} ${(100 * L.m[0]).toFixed(1)}%/${(100 * L.m[1]).toFixed(1)}%`).join('; ') : '-'}), tied to this decision (history ${H ? H.at : '-'} long), each from one of the hero's options, none under ${PT.REROOT_SHARE} of a range; reach per combo against each line's share: within ${(100 * worst).toFixed(2)}% (combos the buckets left out)`);
  }
}

/* ---------- 2. applying a handoff ---------- */
if (want(2)) {
  console.log('\n== 2 applying a handoff ==');
  const { G: G0, h, H } = QUICK.turn, L = likely(H)[0];
  // the river card is drawn when the turn ends: pin it, so every replay below deals the same one
  const G = structuredClone(G0), T = play(structuredClone(G), L.path); G.fixedBoard[4] = T.board[4];
  const A = structuredClone(G); PT.offerHandoff(A, H); play(A, L.path);
  const S = A.streetStart, tr = T.streetStart;
  const want0 = mixOf(L.r[0], tr.base[0], A), want1 = mixOf(L.r[1], tr.base[1], A);
  const dOk = maxDiff(S.base[0], want0) < 1e-6 && maxDiff(S.base[1], want1) < 1e-6;
  const deadOk = [0, 1].every(q => { const dd = dead(A); for (let k = 0; k < PT.NC; k++) if ((dd[PT.CA[k]] || dd[PT.CB[k]]) && S.base[q][k] !== 0) return false; return true; });
  const trkOk = maxDiff(A.trk.base[S.oop], S.base[0]) === 0 && maxDiff(A.trk.base[S.ip], S.base[1]) === 0;
  const same = (x, y) => (x == null || y == null ? x === y : maxDiff(x, y) === 0); // a regular's 'act' range is null (it plays the balanced one)
  const actOk = [S.oop, S.ip].every(s => same(A.trk.act[s], T.trk.act[s])) && same(S.act[0], tr.act[0]) && same(S.act[1], tr.act[1]);
  const c2 = { river: A.street === 3 && !!A.riverStart && A.riverStart === S, applied: !!S.handoff && S.handoff.from === 'Street CFR', mix: dOk, dead: deadOk, trackers: trkOk, act: actOk, cleared: !A.handoffs };
  ok(Object.values(c2).every(Boolean),
    `2 turn #${TURN.seed} along "${lineName(L)}": the river starts from the line's reach (river card out, ${100 * PT.HANDOFF_MIX}% of the trackers' range in) for both players, to 1e-6; the trackers take it; the 'act' ranges are the trackers' own (mix off by ${Math.max(maxDiff(S.base[0], want0), maxDiff(S.base[1], want1)).toExponential(1)})${Object.entries(c2).filter(([, v]) => !v).map(([k]) => k).join(', ') ? ' [failed: ' + Object.entries(c2).filter(([, v]) => !v).map(([k]) => k).join(', ') + ']' : ''}`);
  // a line the solve does not have: the opponent bets an odd size after the hero checks (or the hero bets one)
  {
    const B = structuredClone(G); PT.offerHandoff(B, H);
    const L2 = PT.legal(B, B.toAct), odd = Math.min(L2.maxTo, Math.max(L2.minTo, Math.round(PT.potOf(B) * 0.61) + 7));
    PT.act(B, B.toAct, 'raise', odd); PT.act(B, B.toAct, 'call');
    const B2 = structuredClone(G); PT.act(B2, B2.toAct, 'raise', odd); PT.act(B2, B2.toAct, 'call');
    const cB = { river: B.street === 3 && !!B.streetStart, none: !!B.streetStart && !B.streetStart.handoff, same: !!B.streetStart && !!B2.streetStart && maxDiff(B.streetStart.base[0], B2.streetStart.base[0]) === 0 && maxDiff(B.streetStart.base[1], B2.streetStart.base[1]) === 0 };
    ok(Object.values(cB).every(Boolean),
      `2 a bet of ${(odd / BB).toFixed(2)}bb (on no line of the solve) and a call: the river starts from the trackers' ranges${Object.values(cB).every(Boolean) ? '' : ' ' + JSON.stringify(cB)}`);
  }
  // another hand: refused
  {
    const other = QUICK.flop.G, F = structuredClone(other);
    ok(PT.offerHandoff(F, H) === false && !F.handoffs && PT.applyHandoff(F, H) === false, '2 another hand\'s handoff is refused (the history before the decision, the board and the hero\'s cards must match)');
  }
  // the order: the exact turn's over Street CFR's at the same decision; when its lines miss the one taken, the next one
  {
    const fake = (from, lines) => Object.assign({}, H, { from, lines });
    const zeroed = L.r.map(x => { const y = Float32Array.from(x); for (let k = 0; k < y.length; k += 2) y[k] = 0; return y; });
    const X = fake('Exact turn', [Object.assign({}, L, { r: zeroed })]);
    const C1 = structuredClone(G); PT.offerHandoff(C1, H); PT.offerHandoff(C1, X); play(C1, L.path);
    const C1b = structuredClone(G); PT.offerHandoff(C1b, X); PT.offerHandoff(C1b, H); play(C1b, L.path);
    const Xmiss = fake('Exact turn', [Object.assign({}, L, { path: L.path.concat([L.path[L.path.length - 1]]) })]); // one action longer: never the line taken
    const C2 = structuredClone(G); PT.offerHandoff(C2, Xmiss); PT.offerHandoff(C2, H); play(C2, L.path);
    const cC = { exactFirst: C1.streetStart.handoff.from === 'Exact turn' && C1b.streetStart.handoff.from === 'Exact turn' && maxDiff(C1.streetStart.base[0], C1b.streetStart.base[0]) === 0,
      exactMix: maxDiff(C1.streetStart.base[0], mixOf(zeroed[0], tr.base[0], C1)) < 1e-6, fallback: C2.streetStart.handoff.from === 'Street CFR', fallbackSame: maxDiff(C2.streetStart.base[0], S.base[0]) === 0 };
    ok(Object.values(cC).every(Boolean),
      `2 the exact turn's handoff goes before Street CFR's from the same decision (offered either way round); when its lines miss the one taken, Street CFR's is used${Object.values(cC).every(Boolean) ? '' : ' ' + JSON.stringify(cC)}`);
    // late: the exact turn's comes back once the river has begun: before anyone acts it replaces start and trackers; after, the start only
    const D1 = structuredClone(G); PT.offerHandoff(D1, H); play(D1, L.path);
    const lateOk = PT.applyHandoff(D1, X) && D1.streetStart.handoff.from === 'Exact turn' && maxDiff(D1.trk.base[D1.streetStart.oop], D1.streetStart.base[0]) === 0 && PT.applyHandoff(D1, H) === false;
    const D2 = structuredClone(G); PT.offerHandoff(D2, H); play(D2, L.path);
    PT.act(D2, D2.toAct, 'check');
    const trkAfter = D2.trk.base[D2.streetStart.oop].slice(), late2 = PT.offerHandoff(D2, X);
    ok(lateOk && late2 && D2.streetStart.handoff.from === 'Exact turn' && maxDiff(D2.trk.base[D2.streetStart.oop], trkAfter) === 0 && maxDiff(D2.streetStart.base[0], trkAfter) > 0,
      '2 the exact turn\'s handoff back after the river began: it replaces the river\'s start (and the trackers, while no one has acted; after a check, the start only); Street CFR\'s from the same decision no longer does');
  }
  // no handoff: a river, the fast engine, a multiway turn
  {
    const R = spreadSpots(3, 1, cashOpt, 71000, chipHU)[0].G, Er = PT.evaluate(R, R.hero, {});
    const Ef = PT.evaluate(G, h, { mode: 'fast' });
    const M = (() => {
      for (let i = 0; i < 400; i++) {
        PT.seed((76000 + i * 0x9E3779B1) >>> 0);
        const g = PT.runSetupHand(PT.createRun({ kind: 'cash', size: 6, depth: 100, hands: 50, opp: 'mix' }));
        for (let k = 0; !g.over && k < 400; k++) {
          if (g.toAct === g.hero && g.phase !== 'script') { if (g.street === 2) break; const L2 = PT.legal(g, g.hero); PT.act(g, g.hero, L2.toCall ? 'call' : 'check', 0); continue; }
          if (!SP.botStep(g)) break;
        }
        if (!g.over && g.toAct === g.hero && g.street === 2 && SP.nLive(g) > 2) return { G: g };
      }
      return null;
    })();
    const Em = M ? PT.evaluate(M.G, M.G.hero, {}) : null;
    ok(Er.method === 'River CFR' && !Er.handoff && !Ef.handoff && !!Em && !Em.handoff, `2 no handoff from a river (${Er.method}), the fast engine (${Ef.method}) or a ${M ? SP.nLive(M.G) : '?'}-way turn (${Em ? Em.method : '-'})`);
  }
}

/* ---------- 3. the exact turn's handoff ---------- */
if (want(3)) {
  console.log('\n== 3 the exact turn\'s handoff ==');
  const G = TURN.G, h = G.hero, sizes = PT.heroOptions(G, h).filter(o => o.kind === 'raise').map(o => o.to);
  const LOOSE = { maxMs: 1e9, maxIter: 3000, target: 0.01 };
  const D = PT.wasmTurnDecision(G, h, 'base', sizes, { solve: LOOSE, keep: 1 });
  const tr = PT.WASM_DEEP_TREES.find(t => t.name === D.sol.trees), sp = PT.wasmTurnSpec(G, h, 'base', sizes);
  sp.tree = Object.assign({}, sp.tree, tr.turn); sp.riverTree = Object.assign({}, tr.river); sp.compressed = !!tr.compressed;
  Object.assign(sp, { checkEvery: 25, stall: PT.WASM_PACE.stall, stallBelow: 2 * LOOSE.target }, LOOSE);
  const sol = PT.wasmTurn(sp), start = sol.nodeAt(sp.tree.line);
  let worst = 0, found = 0;
  for (const L of D.lines || []) {
    let id = start;
    for (const a of L.path) { const nd = sol.tree[id], j = nd.acts.findIndex(x => (x.kind === 'bet' ? 'raise' : x.kind) === a.kind && (x.to || 0) === a.to); if (j < 0) { id = -1; break; } id = nd.kids[j]; }
    if (id < 0 || sol.tree[id].type !== 3) continue;
    found++;
    const r = sol.reachAt(id);
    for (let q = 0; q < 2; q++) sp.keep.forEach((k, i) => { worst = Math.max(worst, Math.abs(L.r[q][k] - Math.fround(r[q][i]))); });
  }
  sol.free();
  ok(!D.fail && !D.rerooted && !!D.lines && D.lines.length > 0 && found === D.lines.length && worst === 0,
    `3 turn #${TURN.seed} (${D.sol.trees} tree): ${D.lines ? D.lines.length : 0} lines to the river, each the solve's own reach at its river card, bit for bit (${found} found in a direct solve)`);
  const E = PT.evaluate(G, h, { deep: true, budget: LOOSE });
  ok(E.method === 'Exact turn' && E.handoff && E.handoff.from === 'Exact turn' && E.handoff.lines.length === D.lines.length && E.handoff.at === G.history.length,
    `3 PT.evaluate with deep hands them on (${E.handoff ? E.handoff.lines.length : 0} lines, from ${E.handoff ? E.handoff.from : '-'})`);
}

/* ---------- 4. the deep worker ---------- */
async function section4() {
  console.log('\n== 4 the deep worker ==');
  const out = [];
  const W = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, URL };
  W.globalThis = W; W.self = W;
  W.postMessage = m => { const c = structuredClone(m); setTimeout(() => out.push(c), 0); };
  W.importScripts = (...files) => { for (const f of files) vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), W, { filename: f }); };
  vm.createContext(W);
  vm.runInContext(fs.readFileSync(path.join(JS, 'worker.js'), 'utf8'), W, { filename: 'worker.js' });
  W.__st = ST; vm.runInContext('PT.wasmUse(__st, "st", 1)', W);
  await sleep(5); out.length = 0;
  const waitFor = async id => { while (!out.some(m => m.id === id)) await sleep(5); return out.find(m => m.id === id); };
  const G = TURN.G, h = G.hero;
  // the page copies the hand at the turn decision and at the river decision, before the turn's deep grade is back
  W.onmessage({ data: { type: 'deep', id: 1, G: structuredClone(G), h } });
  const m1 = await waitFor(1), H = m1.E && m1.E.handoff;
  const L = H && likely(H).find(x => { const g = play(structuredClone(G), x.path); return g.street === 3 && !g.over; });
  if (!L) { ok(false, '4 the deep turn grade hands on a line that reaches the river'); return; }
  const Gr = play(structuredClone(G), L.path);
  if (Gr.toAct !== h) PT.act(Gr, Gr.toAct, 'check');
  W.onmessage({ data: { type: 'deep', id: 2, G: structuredClone(Gr), h } });
  const m2 = await waitFor(2);
  // the same river from the handed-on ranges, and from the trackers', on this thread
  const A = structuredClone(Gr); PT.applyHandoff(A, H);
  const Ea = PT.evaluate(A, h, { deep: true }), Et = PT.evaluate(structuredClone(Gr), h, { deep: true });
  const evs = E => E.res.base.map(r => r.ev), same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
  ok(m1.E.method === 'Exact turn' && !!m2.E && m2.E.method === 'River CFR' && same(evs(m2.E), evs(Ea)) && !same(evs(Ea), evs(Et)) && !!A.riverStart.handoff,
    `4 a river request after "${lineName(L)}", copied before the turn's deep grade was back: the worker solves it from the exact turn's ranges (EVs ${evs(m2.E).map(x => x.toFixed(2)).join('/')}, as from them on this thread; from the trackers' ${evs(Et).map(x => x.toFixed(2)).join('/')})`);
}

(async () => {
  if (want(4)) await section4();
  console.log(`\n${pass} passed, ${fail} failed (${((Date.now() - T0) / 1000).toFixed(1)}s)`);
  if (fail) { console.log('Failures:'); for (const f of failed) console.log('  - ' + f); }
  process.exitCode = fail ? 1 : 0;
})();
