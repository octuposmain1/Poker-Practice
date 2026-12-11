/* Stage 1 assertions. node assert_p3.js <projdir> */
const d = process.argv[2];
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs'].forEach(f => require(d + '/js/' + f + '.js')); const PT = globalThis.PT;
PT.initStrategy();
const BB = 100, C = s => PT.parseCards(s); let pass = 0, fail = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); cond ? pass++ : fail++; };
const near = (a, b, t) => Math.abs(a - b) <= t;
const seats = (stacks, types) => stacks.map((s, i) => ({ name: 'P' + i, type: types[i], stack: s * BB }));
// --- Part 1
{ PT.seed(1); const G = PT.createHand({ format: 'cash', heroCards: C('7h2c') }, seats([60, 100, 12], ['reg', 'reg', 'hero']));
  PT.act(G, 0, 'raise', 6000); PT.act(G, 1, 'fold');
  const E = PT.evaluate(G, 2), ev = E.res.base[E.opts.findIndex(o => o.kind === 'call')].ev, f = (E.eqNow * (2450 - 1100) - (1 - E.eqNow) * 1100) / BB, v = PT.preView(G, 2);
  ok(near(E.need, 11 / 24.5, 0.001) && near(v.toCall / (v.pot + v.toCall), 11 / 24.5, 0.001), `60bb jam into 12bb BB: need ${(100 * E.need).toFixed(1)}% (engine and bot view; expected 44.9%)`);
  ok(near(ev, f, 0.01), `  hero call EV ${ev.toFixed(2)}bb = eq x 24.5bb pot formula ${f.toFixed(2)}bb`); }
{ PT.seed(2); const G = PT.createHand({ format: 'cash', heroCards: C('AdKc') }, seats([60, 100, 12], ['hero', 'reg', 'reg'])); G.players[1].folded = true;
  const E = PT.evaluate(G, 0), ji = E.opts.findIndex(o => o.to === 6000), r = E.res.base[ji], c = PT.hypoAct(G, 0, 'raise', 6000), v = PT.preView(c, 2);
  ok(near(v.toCall / (v.pot + v.toCall), 11 / 24.5, 0.001), `hero 60bb jam into 12bb BB: villain need ${(100 * v.toCall / (v.pot + v.toCall)).toFixed(1)}% (expected 44.9%)`);
  ok(r.A === 1200 && r.ev > 0, `  AKo jam risk billed ${(r.A / BB).toFixed(0)}bb (expected 12), EV ${r.ev.toFixed(2)}bb > 0`); }
{ PT.seed(3); const G = PT.createHand({ format: 'cash', heroCards: C('AhJd'), board: C('Js7c2d') }, [{ name: 'V', type: 'reg', stack: 10500 }, { name: 'You', type: 'hero', stack: 2000 }]);
  PT.act(G, 0, 'raise', 500); PT.act(G, 1, 'call'); PT.act(G, 1, 'check'); PT.act(G, 0, 'raise', 10000);
  const v = PT.postView(G, 1), E = PT.evaluate(G, 1), mdf = 1 - (v.toCall + v.committed) / v.pot, ev = E.res.base[E.opts.findIndex(o => o.kind === 'call')].ev, f = (E.eqNow * 2500 - (1 - E.eqNow) * 1500) / BB;
  ok(near(v.toCall / (v.pot + v.toCall), 0.375, 0.001) && near(mdf, 0.4, 0.001) && near(E.need, 0.375, 0.001), `100bb flop shove into 15bb: need ${(100 * E.need).toFixed(1)}%, MDF ${(100 * mdf).toFixed(1)}% (expected 37.5% / 40.0%)`);
  ok(near(ev, f, 0.01), `  call EV ${ev.toFixed(2)}bb = formula ${f.toFixed(2)}bb`); }
{ PT.seed(4); const G = PT.createHand({ format: 'cash', heroCards: C('AhJd'), board: C('Js7c2d') }, [{ name: 'You', type: 'hero', stack: 10500 }, { name: 'V', type: 'reg', stack: 2000 }]);
  PT.act(G, 0, 'raise', 500); PT.act(G, 1, 'call'); PT.act(G, 1, 'check');
  const E = PT.evaluate(G, 0), ai = E.opts.findIndex(o => o.to === 10000), i15 = E.opts.indexOf(PT.evalCustom(G, 0, E, 1500));
  ok(near(E.res.base[ai].ev, E.res.base[i15].ev, 0.01) && E.res.base[ai].A === 1500, `hero 100bb over-shove = 15bb bet: ${E.res.base[ai].ev.toFixed(2)} vs ${E.res.base[i15].ev.toFixed(2)}bb, risk ${E.res.base[ai].A / BB}bb`); }
// --- Part 2a: deep jams, nOpp = 1
function build(n, h, script, hc) {
  const s = []; for (let i = 0; i < n; i++) s.push({ name: 'V' + i, type: i === h ? 'hero' : 'reg', stack: 100 * BB });
  const G = PT.createHand({ format: 'cash', script, heroCards: C(hc) }, s); let a, g = 0;
  while (!G.over && (a = PT.stepAction(G)) && g++ < 40) PT.act(G, a.i, a.kind, a.to); return G;
}
PT.seed(7);
for (const [lbl, mk] of [['SB open-jam', hc => build(6, 4, [], hc)], ['HU open-jam', hc => build(2, 0, [], hc)], ['BTN 4-bet jam vs 10bb 3-bet', hc => build(6, 3, [{ st: 0, i: 3, kind: 'raise', to: 250 }, { st: 0, i: 5, kind: 'raise', to: 1000 }], hc)]]) {
  const row = [];
  for (const hc of ['AsAh', 'KsKh', 'QsQh', '7h2c', 'Kd9c']) {
    const G = mk(hc), h = G.toAct, E = PT.evaluate(G, h), ev = E.res.base.map(r => r.ev), ji = E.opts.findIndex(o => o.to === PT.legal(G, h).maxTo);
    const other = Math.max(...ev.filter((_, i) => i !== ji)), prem = hc[0] === hc[2];
    row.push({ hc, ok: prem ? other > ev[ji] : ev[ji] < Math.min(0, other) - 0.2, jam: ev[ji], other });
  }
  ok(row.every(x => x.ok), `${lbl}: ${row.map(x => `${x.hc} jam ${x.jam.toFixed(2)} / other ${x.other.toFixed(2)}`).join(' | ')}`);
}
// --- Part 2b: smooth gap penalty
{ const w = new Float32Array(169); for (let c = 0; c < 169; c++) w[c] = PT.softPct(c, 0.43); const eqs = PT.eqVsRangeAll(w);
  const R = s => { const c = PT.parseClass(s); return PT.rPre(c, false, eqs[c], 9.5, 1, 'call'); };
  ok(R('AJo') > R('QTo') && R('AJo') * eqs[PT.parseClass('AJo')] > R('QTo') * eqs[PT.parseClass('QTo')], `OOP realization AJo ${R('AJo').toFixed(3)} > QTo ${R('QTo').toFixed(3)}`);
  // biggest drop in realization from one offsuit gap to the next, same high card (A..6), every gap
  let mx = 0, at = '';
  for (let hi = 12; hi >= 4; hi--) for (let lo = hi - 1; lo >= 1; lo--) { const a = PT.RANKS[hi] + PT.RANKS[lo] + 'o', b = PT.RANKS[hi] + PT.RANKS[lo - 1] + 'o', dr = R(a) - R(b); if (dr > mx) { mx = dr; at = a + '>' + b; } }
  ok(mx < 0.1, `largest one-step offsuit gap drop ${mx.toFixed(3)} at ${at} (KJo>KTo ${(R('KJo') - R('KTo')).toFixed(3)})`); }
// --- Part 2c: catchUp
{ const eq = (h, v, b) => { const bi = PT.boardInfo(C(b)), [a1, a2] = C(h), [b1, b2] = C(v); const k = PT.CIDX[a1 * 52 + a2], j = PT.CIDX[b1 * 52 + b2]; const w = new Float32Array(PT.NC), o = new Float32Array(PT.NC); w[k] = 1; o[j] = 1; return PT.eqVsRangePost(bi, w, o)[k]; };
  const x = eq('AsKd', 'Qh9c', '9d6s2h'); ok(x > 0.22 && x < 0.26, `AK vs Q9 on 962r: ${(100 * x).toFixed(1)}% (exact 22.1%, was 32.3%)`);
  const y = eq('6h5c', '9h8h', 'Ah7h2h'), z = eq('6h5c', '9h8h', 'Kh7h2h'); ok(y < 0.03 && z < 0.03, `low 1-card flush draw vs made flush: ${(100 * y).toFixed(1)}% (board ace), ${(100 * z).toFixed(1)}% (exact 0%)`);
  const u = eq('Th5c', '9h8h', 'Ah7h2h'), t = eq('Ah5c', '9h8h', 'Kh7h2h'); ok(u > 0.25 && t > 0.25, `higher 1-card flush draw stays live: ${(100 * u).toFixed(1)}% (board ace, exact 28.9%), ${(100 * t).toFixed(1)}% (exact 28.7%)`); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
