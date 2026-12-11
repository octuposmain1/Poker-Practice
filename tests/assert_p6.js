/* Audit-round assertions (items 1-4). node assert_p6.js <projdir> */
const d = process.argv[2], fs = require('fs'), vm = require('vm');
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs'].forEach(f => require(d + '/js/' + f + '.js')); const PT = globalThis.PT;
PT.initStrategy();
const BB = 100, C = s => PT.parseCards(s); let pass = 0, fail = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); cond ? pass++ : fail++; };
const near = (a, b, t) => Math.abs(a - b) <= t;
function playTo(G) { let a, g = 0; while (!G.over && (a = PT.stepAction(G)) && g++ < 40) PT.act(G, a.i, a.kind, a.to); return G; }
function qq(c, q, hero) { // continue share as the engine reads it: calls / (calls + folds), over the hero's blockers
  const w = PT.rangeOf(c, q, 'base'), pol = PT.policyFor(c, q, 'base'), av = PT.availCounts(hero[0], hero[1]);
  let f = 0, k = 0; for (let x = 0; x < 169; x++) { const m = w[x] * av[x]; f += m * pol.p[x * 3]; k += m * pol.p[x * 3 + 1]; }
  return k / (k + f);
}

// ---- Item 1: risk when called is capped by the biggest stack among those who call
console.log('-- Item 1: multiway mixed-stack risk');
function coSpot(hc, stacks, foldIdx) {
  PT.seed(11);
  const G = playTo(PT.createHand({ format: 'cash', script: [], heroCards: C(hc) }, stacks.map((s, i) => ({ name: 'P' + i, type: i === 2 ? 'hero' : 'reg', stack: s * BB }))));
  for (const i of foldIdx) G.players[i].folded = true;
  const E = PT.evaluate(G, 2), ji = E.opts.findIndex(o => o.to === PT.legal(G, 2).maxTo);
  return { G, E, ji, r: E.res.base[ji], c: PT.hypoAct(G, 2, 'raise', E.opts[ji].to) };
}
for (const hc of ['2s2h', 'AhKc']) {
  const { G, r, c } = coSpot(hc, [100, 100, 60, 60, 100, 12], [4]);
  const pB = qq(c, 3, G.players[2].hand), pS = qq(c, 5, G.players[2].hand), P0 = (1 - pB) * (1 - pS);
  const want = (pB * 6000 + (1 - pB) * pS * 1200) / (1 - P0);
  ok(near(r.lose, want, 5) && r.lose > 1200 && r.lose < 6000, `${hc} CO 60bb jam, BTN 60bb + BB 12bb: billed ${(r.lose / BB).toFixed(2)}bb = expected ${(want / BB).toFixed(2)}bb (BTN calls ${(100 * pB).toFixed(1)}%, BB ${(100 * pS).toFixed(1)}%; was 60bb)`);
}
{ const { r } = coSpot('AhKc', [100, 100, 60, 60, 100, 12], [3, 4]); ok(r.A === 1200 && r.lose === 1200, `only the 12bb BB can call: billed ${r.lose / BB}bb (expected 12)`); }
{ const { r } = coSpot('AhKc', [100, 100, 60, 60, 100, 60], [4]); ok(r.A === 6000 && near(r.lose, 6000, 1e-6), `everyone covers: billed ${(r.lose / BB).toFixed(2)}bb (expected 60)`); }
{ // a call against a short all-in, deep stacks behind: risk is the call, whoever else comes along
  PT.seed(12);
  const G = playTo(PT.createHand({ format: 'cash', script: [{ st: 0, i: 0, kind: 'jam' }], heroCards: C('AhQh') }, [10, 100, 100, 100, 100, 100].map((s, i) => ({ name: 'P' + i, type: i === 2 ? 'hero' : 'reg', stack: s * BB }))));
  const E = PT.evaluate(G, 2), r = E.res.base[E.opts.findIndex(o => o.kind === 'call')];
  ok(r.A === 1000 && near(r.lose, 1000, 1e-6), `call of a 10bb jam with 100bb stacks behind: billed ${(r.lose / BB).toFixed(2)}bb (expected 10)`);
}

// ---- Item 2: 100bb jams
console.log('-- Item 2: 100bb jams');
function build(n, h, script, hc) {
  const s = []; for (let i = 0; i < n; i++) s.push({ name: 'V' + i, type: i === h ? 'hero' : 'reg', stack: 100 * BB });
  return playTo(PT.createHand({ format: 'cash', script, heroCards: C(hc) }, s));
}
const spots = [['BB 3-bet jam vs UTG 2.5bb', hc => build(6, 5, [{ st: 0, i: 0, kind: 'raise', to: 250 }], hc)], ['BB 3-bet jam vs BTN 2.5bb', hc => build(6, 5, [{ st: 0, i: 3, kind: 'raise', to: 250 }], hc)],
  ['BB 3-bet jam vs SB 3bb', hc => build(6, 5, [{ st: 0, i: 4, kind: 'raise', to: 300 }], hc)], ['9-max BB 3-bet jam vs UTG 2.5bb', hc => build(9, 8, [{ st: 0, i: 0, kind: 'raise', to: 250 }], hc)],
  ['SB open-jam', hc => build(6, 4, [], hc)], ['HU open-jam', hc => build(2, 0, [], hc)]];
for (const [lbl, mk] of spots) {
  const row = [];
  for (const hc of ['AsAh', 'KsKh', 'QsQh', '7h2c', 'Kd9c', 'JsJh', 'AhKc']) {
    PT.seed(7);
    const G = mk(hc), h = G.toAct, E = PT.evaluate(G, h), ev = E.res.base.map(r => r.ev), ji = E.opts.findIndex(o => o.to === PT.legal(G, h).maxTo);
    const other = Math.max(...ev.filter((_, i) => i !== ji)), trash = hc === '7h2c' || hc === 'Kd9c';
    row.push({ hc, ok: trash ? ev[ji] < Math.min(0, other) - 0.2 : other > ev[ji], jam: ev[ji], other });
  }
  ok(row.every(x => x.ok), `${lbl}: ${row.map(x => `${x.hc.slice(0, 2)} ${x.jam.toFixed(2)}/${x.other.toFixed(2)}${x.ok ? '' : '!'}`).join(' ')}`);
}
{ const s = w => Math.min(PT.PF.air3Max, PT.PF.airShareF * Math.pow(w / PT.PF.air3Ref, PT.PF.air3Exp));
  ok(s(0.17) < s(0.43) && s(0.17) <= PT.PF.airShareF && s(0.8) === PT.PF.air3Max, `3-bet jam air share: ${s(0.11).toFixed(3)} vs 9-max UTG, ${s(0.17).toFixed(3)} vs UTG, ${s(0.43).toFixed(3)} vs BTN, ${s(0.8).toFixed(3)} heads-up (4-bet+ ${PT.PF.airShareF})`); }

// ---- Item 3: a preflop raise that puts the covered player all in reads as a jam
console.log('-- Item 3: effective all-in');
{ const read = {}, evs = {};
  for (const to of [250, 2000, 6000]) {
    PT.seed(5);
    const G = playTo(PT.createHand({ format: 'cash', script: [], heroCards: C('9h8h') }, [{ name: 'You', type: 'hero', stack: 6000 }, { name: 'V', type: 'reg', stack: 2000 }]));
    const E = PT.evaluate(G, 0), o = to === 6000 ? E.opts.find(x => x.to === 6000) : PT.evalCustom(G, 0, E, to);
    evs[to] = E.res.base[E.opts.indexOf(o)].ev; read[to] = PT.rangeWidth(PT.hypoAct(G, 0, 'raise', to).trk.base[0]);
  }
  // 20bb is inside the push/fold fade (15-25bb, pushfold_cfr.js): a shove now reads as the solved push range, wider than the
  // old perceived jam width (56.9%), so the open/shove gap is 10+ points rather than 20+
  ok(near(read[2000], read[6000], 1e-6) && read[250] > read[2000] + 0.1, `HU 60bb vs 20bb BB: raise to 20bb reads as ${(100 * read[2000]).toFixed(1)}% like the jam (${(100 * read[6000]).toFixed(1)}%), a 2.5bb open as ${(100 * read[250]).toFixed(1)}%`);
  ok(near(evs[2000], evs[6000], 0.01), `  same EV: 20bb ${evs[2000].toFixed(2)} vs jam ${evs[6000].toFixed(2)}bb`); }
{ PT.seed(6); // 6-max BTN 60bb vs blinds of 15bb and 20bb: 20bb is all the blinds can match
  const G = playTo(PT.createHand({ format: 'cash', script: [], heroCards: C('9h8h') }, [100, 100, 100, 60, 15, 20].map((s, i) => ({ name: 'P' + i, type: i === 3 ? 'hero' : 'reg', stack: s * BB }))));
  const w20 = PT.rangeWidth(PT.hypoAct(G, 3, 'raise', 2000).trk.base[3]), wJ = PT.rangeWidth(PT.hypoAct(G, 3, 'raise', 6000).trk.base[3]), w25 = PT.rangeWidth(PT.hypoAct(G, 3, 'raise', 250).trk.base[3]);
  ok(near(w20, wJ, 1e-6) && w25 > w20, `BTN 60bb vs 15bb SB / 20bb BB: 20bb reads as the jam (${(100 * w20).toFixed(1)}% = ${(100 * wJ).toFixed(1)}%; 2.5bb open ${(100 * w25).toFixed(1)}%)`); }
{ PT.seed(6); // deep blinds: a 20bb raise from 100bb stays a raise
  const G = playTo(PT.createHand({ format: 'cash', script: [], heroCards: C('9h8h') }, [100, 100, 100, 100, 100, 100].map((s, i) => ({ name: 'P' + i, type: i === 3 ? 'hero' : 'reg', stack: s * BB }))));
  const w20 = PT.rangeWidth(PT.hypoAct(G, 3, 'raise', 2000).trk.base[3]), wJ = PT.rangeWidth(PT.hypoAct(G, 3, 'raise', 10000).trk.base[3]);
  ok(Math.abs(w20 - wJ) > 0.05, `100bb deep: a 20bb raise is not read as a jam (${(100 * w20).toFixed(1)}% vs jam ${(100 * wJ).toFixed(1)}%)`); }

// ---- Item 4: backup sanitizer (the real BK code, run outside the page)
console.log('-- Item 4: backup sanitizer');
const app = fs.readFileSync(d + '/js/app.js', 'utf8'), views = fs.readFileSync(d + '/js/views.js', 'utf8');
const grab = (src, re) => src.match(re)[0];
const bkSrc = views.slice(views.indexOf('const BK = (() => {'), views.indexOf('return { hand, run };\n})();') + 'return { hand, run };\n})();'.length);
const BK = vm.runInNewContext([grab(app, /const VRANK = .*;/), grab(app, /const KIND = .*;/), grab(app, /const DRILL = .*;/), grab(views, /const OPP = .*;/), bkSrc, 'BK'].join('\n'), { PT, Date, Math, JSON, Number, Set, Object, Array, String });
const live = PT.createRun({ kind: 'sng', size: 6, struct: 'turbo', opp: 'mix', exam: false }), J = x => JSON.parse(JSON.stringify(x));
ok(BK.run(J(live)).status === 'live', 'a whole live sit & go stays live');
const mtt = PT.createRun({ kind: 'mtt', size: 9, field: 45, struct: 'turbo', opp: 'mix', exam: false });
ok(BK.run(J(mtt)).status === 'live', `a whole live 45-player tournament (${mtt.tables.length} tables) stays live`);
const broken = [
  ['the hero is already out', r => { r.players[0].out = 4; }],
  ['the hero has no seat', r => { r.tables[0].seats = r.tables[0].seats.map(s => s === 0 ? null : s); }],
  ['a player is seated twice', r => { const t = r.tables[0], j = t.seats.findIndex(s => s != null && s !== 0), k = t.seats.findIndex((s, i) => i !== j && s !== 0); t.seats[k] = t.seats[j]; }],
  ['only the hero is still in', r => { r.players.forEach((p, i) => { if (i) p.out = i + 1; }); }],
  ['nobody left at the hero\'s table', r => { const t = r.tables.find(x => x.seats.includes(0)); for (const s of t.seats) if (s != null && s !== 0) r.players[s].out = 9; }]];
for (const [lbl, f] of broken) { const r = J(live); f(r); const b = BK.run(r); ok(b.status === 'ended', `live run with ${lbl} comes in as ended (${b.status})`); }
{ const r = J(live); r.payouts = []; r.status = 'done'; const b = BK.run(r); ok(JSON.stringify(b.payouts) === JSON.stringify(PT.payouts('sng', 6, 6)), `empty sit & go payouts default to ${JSON.stringify(b.payouts)}`); }
{ const r = J(mtt); delete r.payouts; const b = BK.run(r); ok(b.status === 'live' && b.payouts.length === PT.payouts('mtt', 45, 9).length, `missing tournament payouts default (${b.payouts.length} paid) and the run stays live`); }
{ const cash = PT.createRun({ kind: 'cash', size: 6, depth: 100, hands: 30, opp: 'mix', exam: false }); const b = BK.run(J(cash)); ok(b.status === 'live' && b.payouts.length === 0, 'a whole live cash session stays live with no payouts'); }
// hands: seat counts the replay can show
PT.seed(3);
const G9 = PT.createHand({ format: 'cash', script: null, heroCards: null }, Array.from({ length: 9 }, (_, i) => ({ name: 'P' + i, type: i ? 'reg' : 'hero', stack: 10000 })));
PT.dealHoles(G9);
const hd9 = PT.handData(G9), rec = n => ({ id: 'h_test' + n, t: 1, mode: 'random', fmt: 'cash', n, dec: [{ ctx: 'x', loss: 0, st: 0, v: 'best', ch: 'Fold', best: 'Fold', hi: 0, g: { v: 'best', opts: [{ label: 'Fold', kind: 'fold', ev: 0 }], facts: { n } } }] });
{ const x = rec(9); x.hand = J(hd9); const b = BK.hand(x); ok(b && b.hand && b.hand.seats.length === 9 && b.n === 9, '9-seat hand keeps its hand data'); }
{ const x = rec(10); x.hand = J(hd9); x.hand.seats.push({ name: 'X', type: 'reg', stack: 10000 }); x.hand.holes.push(null); const b = BK.hand(x);
  ok(b && !b.hand && b.n === 9 && b.dec[0].g.facts.n === 9, `10-seat hand: hand data dropped (${b && b.hand ? 'kept' : 'dropped'}), n ${b && b.n}, facts.n ${b && b.dec[0].g.facts.n}`);
  let crash = null; try { PT.replayState({ hand: J(hd9) }, 0); } catch (e) { crash = e.message; } ok(!crash, '9-seat hand data replays without error' + (crash ? ': ' + crash : '')); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
