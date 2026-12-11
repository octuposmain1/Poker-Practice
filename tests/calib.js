/* Preflop calibration harness: measures the six target invariants and the bots' response rates.
   Usage: node calib.js <project dir> [json overrides for PT.RC / PT.PF] [sections, comma list] */
const dir = process.argv[2];
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session'].forEach(f => require(dir + '/js/' + f + '.js'));
const PT = globalThis.PT, BB = 100;
const ov = process.argv[3] && process.argv[3] !== '-' ? JSON.parse(process.argv[3]) : {};
if (ov.RC) Object.assign(PT.RC, ov.RC);
if (ov.PF && PT.PF) Object.assign(PT.PF, ov.PF);
const only = process.argv[4] ? process.argv[4].split(',') : null;
PT.initStrategy();
const C = s => PT.parseCards(s), f2 = x => (x >= 0 ? '+' : '') + x.toFixed(2), pc = x => (x * 100).toFixed(1) + '%';
const size = c => PT.classSize(c);
function cardsFor(name) { const a = name[0], b = name[1]; if (a === b) return C(a + 's' + b + 'h'); return C(name[2] === 's' ? a + 's' + b + 's' : a + 's' + b + 'h'); }
function seats(n, hero) { return Array.from({ length: n }, (_, i) => ({ name: i === hero ? 'You' : 'V' + i, type: i === hero ? 'hero' : 'reg', stack: 100 * BB })); }
function spot(hero, acts, hand) {
  const G = PT.createHand({ format: 'cash', script: [], heroCards: cardsFor(hand) }, seats(6, hero));
  let k = 0, g = 0;
  while (!G.over && G.toAct !== hero && g++ < 40) { const i = G.toAct, a = acts.find(x => x[0] === i && !x.done); if (a) { a.done = 1; PT.act(G, i, a[1], a[2]); } else PT.act(G, i, 'fold'); }
  acts.forEach(a => delete a.done);
  G.phase = 'live'; PT.dealHoles(G);
  return G;
}
function bestOf(E) { const b = E.res.base; let bi = 0; b.forEach((x, k) => { if (x.ev > b[bi].ev + 1e-9) bi = k; }); return bi; }
function summary(E) {
  const b = E.res.base, out = { fold: null, call: null, check: null, raise: null, raiseLbl: '', jam: null, best: E.opts[bestOf(E)] };
  E.opts.forEach((o, k) => {
    if (o.kind === 'raise') { if (out.raise === null || b[k].ev > out.raise) { out.raise = b[k].ev; out.raiseLbl = o.label; } if (o.label.startsWith('All-in')) out.jam = b[k].ev; }
    else out[o.kind] = b[k].ev;
  });
  return out;
}
const kindOf = (G, o) => o.kind === 'raise' ? (o.label.startsWith('All-in') ? 'jam' : 'raise') : o.kind;
function grid(hero, acts) {
  let tot = 0; const m = { fold: 0, call: 0, check: 0, raise: 0, jam: 0 };
  for (let c = 0; c < 169; c++) {
    const G = spot(hero, acts.map(a => a.slice()), PT.className(c)), E = PT.evaluate(G, hero), o = E.opts[bestOf(E)];
    m[kindOf(G, o)] += size(c); tot += size(c);
  }
  for (const k in m) m[k] /= tot;
  return m;
}
function line(hero, acts, hands) {
  return hands.map(h => { const G = spot(hero, acts.map(a => a.slice()), h), E = PT.evaluate(G, hero), s = summary(E);
    const parts = []; if (s.call !== null) parts.push('call ' + f2(s.call)); if (s.check !== null) parts.push('check ' + f2(s.check)); parts.push(s.raiseLbl.replace('Raise to ', 'r') + ' ' + f2(s.raise));
    return `${h}[${kindOf(G, s.best)}] ${parts.join(' ')}`; }).join(' | ');
}
const want = k => !only || only.includes(k);
const R = {};
const t0 = Date.now();
if (want('1')) {
  const acts = [[3, 'raise', 250]];
  const m = grid(5, acts); R.inv1 = m;
  console.log(`1 BB vs BTN 2.5bb: defend ${pc(1 - m.fold)} = call ${pc(m.call)} + 3-bet ${pc(m.raise + m.jam)} (jam ${pc(m.jam)})`);
  console.log('   ' + line(5, acts, ['A7o', 'K9o', '76s', '95o', '72o']));
  console.log('   ' + line(5, acts, ['AA', 'KK', 'AKs', 'QJo', 'A5s']));
}
if (want('2')) {
  const acts = [[0, 'raise', 250]];
  const m = grid(5, acts); R.inv2 = m;
  console.log(`2 BB vs UTG 2.5bb: defend ${pc(1 - m.fold)} = call ${pc(m.call)} + 3-bet ${pc(m.raise + m.jam)}`);
  console.log('   ' + line(5, acts, ['KQo', 'QJo', 'AJo', 'K9o', 'A7o']));
}
if (want('3')) {
  const acts = [[3, 'raise', 250]];
  const m = grid(4, acts); R.inv3 = m;
  console.log(`3 SB vs BTN 2.5bb: continue ${pc(1 - m.fold)} = call ${pc(m.call)} + 3-bet ${pc(m.raise + m.jam)}`);
  console.log('   ' + line(4, acts, ['K9o', '76s', 'AJo', 'KQs', 'TT']));
}
if (want('4')) {
  const tgt = PT.rfiWidth ? [0, 1, 2, 3, 4].map(h => PT.rfiWidth(5 - h, 6, false)) : [];
  const row = [];
  for (let h = 0; h < 5; h++) { const m = grid(h, []); row.push(`${PT.POS[6][h]} ${pc(m.raise + m.jam)}${m.call ? ' (+limp ' + pc(m.call) + ')' : ''} tgt ${pc(tgt[h])}`); R['rfi' + h] = m.raise + m.jam; }
  console.log('4 RFI graded: ' + row.join(' | '));
}
if (want('5')) {
  const acts = [[3, 'call']];
  console.log('5 BB option vs BTN limp: ' + line(5, acts, ['72o', 'K9o', '76s', 'AJo', 'QQ']));
  const m = grid(5, acts); R.inv5 = m;
  console.log(`   BB iso-raises ${pc(m.raise + m.jam)} of hands (jam ${pc(m.jam)})`);
}
if (want('6')) {
  for (const h of [0, 3]) {
    const row = ['AA', 'KK', 'AKs', 'QQ', '72o', 'K9o'].map(hand => { const G = spot(h, [], hand), E = PT.evaluate(G, h), s = summary(E);
      const o25 = E.res.base[E.opts.findIndex(o => o.kind === 'raise' && o.to === 250)].ev; return `${hand} open ${f2(o25)} jam ${f2(s.jam)}`; });
    console.log(`6 ${PT.POS[6][h]} 100bb: ` + row.join(' | '));
  }
}
if (want('s')) {
  const m = grid(4, []); console.log(`S SB RFI: raise ${pc(m.raise)} jam ${pc(m.jam)} limp ${pc(m.call)}`);
  console.log('   ' + line(4, [], ['72o', 'T4o', 'K5o', 'Q7o', '96o', '75s']));
  console.log('   ' + line(4, [], ['AA', 'KK', 'A9o', 'J8o', 'K2s', 'Q4s']));
  const m2 = grid(3, []); console.log(`S BTN RFI: raise ${pc(m2.raise)} jam ${pc(m2.jam)}`);
  console.log('   ' + line(3, [], ['K5o', 'Q7o', 'J7o', '96s', '75s', 'T7o']));
}
function resp(G, i) {
  const pol = PT.policyFor(G, i, 'base'), w = PT.rangeOf(G, i, 'base'); let f = 0, c = 0, r = 0, t = 0;
  for (let k = 0; k < 169; k++) { const x = w[k] * size(k); t += x; f += x * pol.p[k * 3]; c += x * pol.p[k * 3 + 1]; r += x * pol.p[k * 3 + 2]; }
  return { f: f / t, c: c / t, r: r / t, to: pol.raiseTo, width: PT.rangeWidth(w) };
}
function chain(acts, who) { const G = PT.createHand({ format: 'cash', script: [] }, seats(6, -1)); for (const a of acts) PT.act(G, a[0], a[1], a[2]); return resp(G, who); }
const fmtR = x => `fold ${pc(x.f)} call ${pc(x.c)} raise ${pc(x.r)}`;
if (want('p')) {
  const F = i => [i, 'fold'];
  console.log('P BTN open vs BB 3-bet 7.5bb: ' + fmtR(chain([F(0), F(1), F(2), [3, 'raise', 250], F(4), [5, 'raise', 750]], 3)));
  console.log('P BTN open vs BB 3-bet 10bb:  ' + fmtR(chain([F(0), F(1), F(2), [3, 'raise', 250], F(4), [5, 'raise', 1000]], 3)));
  console.log('P UTG open vs BTN 3-bet 7.5bb: ' + fmtR(chain([[0, 'raise', 250], F(1), F(2), [3, 'raise', 750], F(4), F(5)], 0)));
  console.log('P UTG open vs BB 3-bet 10bb:  ' + fmtR(chain([[0, 'raise', 250], F(1), F(2), F(3), F(4), [5, 'raise', 1000]], 0)));
  console.log('P CO open vs BTN 3-bet 7.5bb: ' + fmtR(chain([F(0), F(1), [2, 'raise', 250], [3, 'raise', 750], F(4), F(5)], 2)));
  console.log('P BTN limp vs BB iso 5bb:     ' + fmtR(chain([F(0), F(1), F(2), [3, 'call'], F(4), [5, 'raise', 500]], 3)));
  console.log('P BTN limp vs BB iso 3bb:     ' + fmtR(chain([F(0), F(1), F(2), [3, 'call'], F(4), [5, 'raise', 300]], 3)));
  console.log('P SB complete vs BB iso 4bb:  ' + fmtR(chain([F(0), F(1), F(2), F(3), [4, 'call'], [5, 'raise', 400]], 4)));
  for (const h of [0, 3]) {
    const acts = []; for (let i = 0; i < h; i++) acts.push(F(i)); acts.push([h, 'raise', 10000]);
    const G = PT.createHand({ format: 'cash', script: [] }, seats(6, h)); for (const a of acts) PT.act(G, a[0], a[1], a[2]);
    const jw = PT.rangeWidth(G.trk.base[h]);
    const calls = []; for (let j = h + 1; j < 6; j++) calls.push(pc(resp(G, j).c));
    console.log(`P ${PT.POS[6][h]} 100bb jam: perceived width ${pc(jw)}; callers ${calls.join(' ')}`);
  }
}
console.log(`(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
if (process.env.CALIB_JSON) require('fs').writeFileSync(process.env.CALIB_JSON, JSON.stringify(R));
