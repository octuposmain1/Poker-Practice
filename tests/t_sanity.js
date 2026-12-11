/* Phase-1 engine sanity sweep.
   Usage: node tests/t_sanity.js [app dir, default ./public] [sections: all | comma list of 1-9] [--json out.json]
   Every check prints the numbers behind it, then PASS or FAIL. Exit code 1 if anything fails.
   Sections:
     1 trash hands never auto-profit preflop        5 exact unequal-stack risk and bubble-factor amounts
     2 no AA/KK shove spew at 50bb+                 6 ICM: bubble BF / need, bot tightening, heads-up BF = 1
     3 no depth cliffs (>8 points per 1bb)          7 squeeze cold-caller, cold 4-bet, 16bb limper defence
     4 no pure-air river / turn auto-profit         8 hostile backup input and UI guards
                                                    9 calibration bands + t_runs, t_post, t_stress, assert_* */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm'), cp = require('child_process');
const args = process.argv.slice(2), jsonAt = args.indexOf('--json'), jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
const D = path.resolve(args[0] || path.join(__dirname, '..', 'public'));
const SECT = args[1] && args[1] !== 'all' ? new Set(args[1].split(',')) : null;
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs'].forEach(f => require(path.join(D, 'js', f + '.js')));
const PT = globalThis.PT; PT.initStrategy();
const BB = 100, C = s => PT.parseCards(s), f2 = x => (x >= 0 ? '+' : '') + x.toFixed(2), f3 = x => (x >= 0 ? '+' : '') + x.toFixed(3), pc = x => (100 * x).toFixed(1) + '%';
const want = k => !SECT || SECT.has(String(k));
let pass = 0, fail = 0; const failed = [], M = {};
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const T0 = Date.now(), lap = () => ((Date.now() - T0) / 1000).toFixed(1) + 's';

/* ---------- spot helpers ---------- */
const FORMATS = {
  cash: { label: 'cash', sizes: [2, 6, 9], cfg: () => ({ format: 'cash' }) },
  mtt: { label: 'MTT+ante', sizes: [2, 6, 9], cfg: () => ({ format: 'mtt', ante: true }) },
  bubble: { label: '4-handed bubble', sizes: [4], cfg: () => ({ format: 'mtt', ante: true, stage: 'bubble', prizes: PT.PRIZES.bubble4 }) },
  ft: { label: '6-handed FT', sizes: [6], cfg: () => ({ format: 'mtt', ante: true, stage: 'final', prizes: PT.PRIZES.final6 }) },
  hu: { label: 'HU final', sizes: [2], cfg: () => ({ format: 'mtt', ante: true, stage: 'final', prizes: PT.PRIZES.hu }) }
};
const seat = n => ({ btn: n === 2 ? 0 : n - 3, sb: n === 2 ? 0 : n - 2, bb: n - 1, co: n >= 4 ? n - 4 : 0 });
/* Plays the scripted line (unscripted players fold preflop / check postflop) up to the hero's live decision. */
function hand(o) {
  const st = o.stacks || Array(o.n).fill(o.depth);
  const seats = st.map((s, i) => ({ name: 'P' + i, type: i === o.h ? 'hero' : 'reg', stack: Math.round(s * BB) }));
  const cfg = Object.assign(FORMATS[o.fmt || 'cash'].cfg(), { script: o.script || [], heroCards: o.hc ? C(o.hc) : null, board: o.board ? C(o.board) : null });
  PT.seed(o.seed || 7);
  const G = PT.createHand(cfg, seats);
  let a, g = 0; while (!G.over && (a = PT.stepAction(G)) && g++ < 80) PT.act(G, a.i, a.kind, a.to);
  return G;
}
const live = (G, h) => !G.over && G.toAct === h;
function options(G, h) {
  const E = PT.evaluate(G, h), L = PT.legal(G, h);
  return { E, L, rows: E.opts.map((o, k) => ({ o, ev: E.res.base[k].ev, r: E.res.base[k], k: o.kind === 'raise' ? (o.to >= L.maxTo ? 'jam' : 'raise') : o.kind })) };
}
/* The lookahead's rows. Heads-up rivers are solved exactly (river_cfr.js) and heads-up flops and turns one street deep
   (street_cfr.js); E.look keeps the lookahead's rows, which still decide multiway pots, the Fast grading mode, and
   stand in when a solver can't take a spot. Section 4's "pure air never auto-profits" is a property of the lookahead's
   defence model (balanced opponents defend at MDF); an equilibrium may bet every hand when the bettor's range
   dominates, a range bet (tests/t_cfr.js and tests/t_street.js check the solvers instead). */
function optionsLook(G, h) {
  const E = PT.evaluate(G, h, { look: true }), L = PT.legal(G, h);
  const X = { E, L, rows: E.opts.map((o, k) => ({ o, ev: E.res.base[k].ev, r: E.res.base[k], k: o.kind === 'raise' ? (o.to >= L.maxTo ? 'jam' : 'raise') : o.kind })) };
  if (!X.E.look) return X;
  return Object.assign({}, X, { rows: X.E.opts.map((o, k) => ({ o, ev: X.E.look.base[k].ev, r: X.E.look.base[k], k: o.kind === 'raise' ? (o.to >= X.L.maxTo ? 'jam' : 'raise') : o.kind })) });
}
function customEV(G, h, X, to) { const o = PT.evalCustom(G, h, X.E, to), k = X.E.opts.indexOf(o); return { ev: X.E.res.base[k].ev, to: o.to }; }
const passive = X => Math.max(0, ...X.rows.filter(r => r.k === 'call' || r.k === 'check').map(r => r.ev));
/* A bot's preflop policy at its node, as shares of the range it holds there. */
function freqs(G, i) {
  const pol = PT.policyFor(G, i, 'base'), w = PT.rangeOf(G, i, 'base');
  let f = 0, c = 0, r = 0, t = 0;
  if (G.street === 0) for (let x = 0; x < 169; x++) { const m = w[x] * PT.classSize(x); t += m; f += m * pol.p[x * 3]; c += m * pol.p[x * 3 + 1]; r += m * pol.p[x * 3 + 2]; }
  else for (const k of PT.boardInfo(G.board).live) { const m = w[k]; t += m; f += m * pol.p[k * 3]; c += m * pol.p[k * 3 + 1]; r += m * pol.p[k * 3 + 2]; }
  return { f: f / t, c: c / t, r: r / t, to: pol.raiseTo };
}
const raise = (i, to) => ({ st: 0, i, kind: 'raise', to }), call = i => ({ st: 0, i, kind: 'call' }), jam = i => ({ st: 0, i, kind: 'jam' });

/* ================= 1. trash never auto-profits preflop ================= */
if (want(1)) {
  console.log('\n== 1. Trash (72o/83o/93o) never auto-profits preflop: best raise/jam EV minus max(fold 0, call/check), bb ==');
  /* Three scopes, each reported on its own lines:
     strict  chip EV (cash, MTT+ante) away from blind-vs-blind: no trash raise may beat the passive option by more than TOL.
     bvb     MTT blind vs blind with the 1bb big-blind ante (heads-up, and the SB first in): the ante is dead money that
             heads-up and SB-vs-BB ranges open almost every hand against, so small trash edges are expected; held to TOL_BVB.
     icm     4-handed bubble and 6-handed final table: under ICM the callers' bubble factor makes near-any-two steals and
             resteals correct (ICM push/fold Nash: SB pushes ~99.7% at 14bb, see section 6), so these lines are printed
             for information and the bots' bubble calling is checked against that Nash in section 6 instead. */
  const TRASH = ['7h2c', '8d3c', '9s3d'], DEP = [14, 18, 22, 24.5, 30, 40, 41, 55, 60, 61, 100, 200], TOL = 0.05, TOL_BVB = 0.35;
  const cats = {}; let n0 = 0;
  const rec = (sc, cat, lbl, edge) => { const key = sc + '|' + cat, c = cats[key] || (cats[key] = { sc, cat, n: 0, bad: 0, worst: [] }); c.n++; n0++; if (edge > (sc === 'bvb' ? TOL_BVB : TOL)) c.bad++; c.worst.push({ lbl, edge }); };
  let FK = 'cash', NN = 6, SB = -1;
  const scopeOf = (cat, h) => FK === 'bubble' || FK === 'ft' ? 'icm' : FK === 'mtt' && (NN === 2 || (cat === 'rfi' && h === SB)) ? 'bvb' : 'strict';
  const probe = (cat, lbl, G, h, extra) => {
    if (!live(G, h)) return;
    const X = options(G, h), pas = passive(X), sc = scopeOf(cat, h);
    for (const r of X.rows) if (r.k === 'raise' || r.k === 'jam') rec(sc, cat === 'rfi' && r.k === 'jam' ? 'rfi-jam' : cat, `${lbl} ${r.o.label}`, r.ev - pas);
    if (extra) for (const to of extra) { const c = customEV(G, h, X, to); rec(sc, 'custom-open', `${lbl} custom ${c.to / BB}bb`, c.ev - pas); }
  };
  for (const fk of ['cash', 'mtt', 'bubble', 'ft']) for (const n of FORMATS[fk].sizes) {
    const s = seat(n); FK = fk; NN = n; SB = n === 2 ? 0 : s.sb;
    for (const d of DEP) for (const hc of TRASH) {
      const tag = `${FORMATS[fk].label} ${n}p ${d}bb ${hc.slice(0, 2)}`;
      const P = PT.POS[n];
      for (const h of [...new Set(n === 2 ? [0] : [0, s.btn, s.sb])])
        probe('rfi', `${tag} ${P[h]} RFI`, hand({ n, h, depth: d, fmt: fk, hc }), h, [1500, 2000, 3000, 4000, 4800].filter(x => x <= 0.6 * d * BB));
      const opener = n === 2 ? 0 : s.co, heroes = n === 2 ? [1] : [...new Set([s.btn, s.sb, s.bb])].filter(x => x > opener);
      for (const os of [220, 250, 300]) for (const h of heroes) probe('3bet', `${tag} ${P[h]} vs ${P[opener]} ${os / BB}bb`, hand({ n, h, depth: d, fmt: fk, hc, script: [raise(opener, os)] }), h);
      if (n >= 6) probe('3bet', `${tag} BB vs UTG 2.5bb`, hand({ n, h: s.bb, depth: d, fmt: fk, hc, script: [raise(0, 250)] }), s.bb);
      // as the opener facing a 3-bet (bot-sized): 2.2x / 2.6x 4-bets and the jam
      const op = n === 2 ? 0 : s.btn, tb = n === 2 ? 1 : s.bb;
      for (const os of [220, 250]) probe('4bet', `${tag} ${P[op]} ${os / BB}bb vs ${P[tb]} 3-bet`, hand({ n, h: op, depth: d, fmt: fk, hc, script: [raise(op, os), { st: 0, i: tb, kind: 'raise' }] }), op);
      if (n >= 4) probe('4bet', `${tag} CO 2.5bb vs BTN 3-bet`, hand({ n, h: s.co, depth: d, fmt: fk, hc, script: [raise(s.co, 250), { st: 0, i: s.btn, kind: 'raise' }] }), s.co);
      // as the 3-bettor facing a bot-sized 4-bet: the 5-bet jam
      probe('5bet', `${tag} ${P[tb]} 3-bet vs ${P[op]} 4-bet`, hand({ n, h: tb, depth: d, fmt: fk, hc, script: [raise(op, 250), raise(tb, n === 2 ? 1000 : 1100), { st: 0, i: op, kind: 'raise' }] }), tb);
    }
  }
  for (const c of Object.values(cats).sort((a, b) => ['strict', 'bvb', 'icm'].indexOf(a.sc) - ['strict', 'bvb', 'icm'].indexOf(b.sc))) {
    c.worst.sort((a, b) => b.edge - a.edge);
    const tol = c.sc === 'bvb' ? TOL_BVB : TOL, over5 = c.worst.filter(x => x.edge > TOL).length;
    const msg = `1 ${c.sc} ${c.cat}: ${c.bad}/${c.n} spots over +${tol}bb${c.sc === 'bvb' ? ` (${over5} over +${TOL})` : ''}; worst ${c.worst.slice(0, 3).map(x => `${x.lbl} ${f2(x.edge)}`).join(' | ')}`;
    if (c.sc === 'icm') console.log('INFO ' + msg); else ok(c.bad === 0, msg);
    M['1.' + c.sc + '.' + c.cat] = { n: c.n, bad: c.bad, over5, worst: c.worst[0] };
  }
  // the reported repro: 9-max 24.5bb, CO opens 2bb, SB 8c3s must be a fold
  for (const fk of ['cash', 'mtt']) {
    const G = hand({ n: 9, h: 7, depth: 24.5, fmt: fk, hc: '8c3s', script: [raise(5, 200)] }), X = options(G, 7);
    const best = X.rows.reduce((a, b) => b.ev > a.ev ? b : a);
    ok(best.k === 'fold' || best.ev <= TOL, `1 repro ${FORMATS[fk].label} 9-max 24.5bb CO 2bb, SB 8c3s: best ${best.o.label} ${f2(best.ev)} (${X.rows.map(r => `${r.o.label} ${f2(r.ev)}`).join(', ')})`);
    M['1.repro.' + fk] = best.ev;
  }
  console.log(`   (${n0} options checked, ${lap()})`);
}

/* ================= 2. no AA/KK shove spew at 50bb+ ================= */
if (want(2)) {
  console.log('\n== 2. AA/KK at 55bb+: the best non-jam raise beats the jam (margin in bb) ==');
  const DEP = [55, 60, 61, 100, 200]; let n0 = 0, bad = 0; const worst = [];
  const probe = (lbl, G, h) => {
    if (!live(G, h)) return;
    const X = options(G, h), j = X.rows.find(r => r.k === 'jam'), rs = X.rows.filter(r => r.k === 'raise');
    if (!j || !rs.length) return;
    const b = rs.reduce((a, x) => x.ev > a.ev ? x : a), m = b.ev - j.ev; n0++; if (m <= 0) bad++; worst.push({ lbl, m, j: j.ev, b: b.ev });
  };
  for (const fk of ['cash', 'mtt', 'bubble', 'ft']) for (const n of FORMATS[fk].sizes) {
    const s = seat(n), P = PT.POS[n];
    for (const d of DEP) for (const hc of ['AsAh', 'KsKh']) {
      const tag = `${FORMATS[fk].label} ${n}p ${d}bb ${hc.slice(0, 2)}`;
      for (const h of [...new Set(n === 2 ? [0] : [0, s.btn, s.sb])]) probe(`${tag} ${P[h]} RFI`, hand({ n, h, depth: d, fmt: fk, hc }), h);
      const opener = n === 2 ? 0 : s.co;
      for (const h of n === 2 ? [1] : [...new Set([s.btn, s.bb])].filter(x => x > opener)) probe(`${tag} ${P[h]} vs ${P[opener]} 2.5bb`, hand({ n, h, depth: d, fmt: fk, hc, script: [raise(opener, 250)] }), h);
      if (d >= 100) { const op = n === 2 ? 0 : s.btn, tb = n === 2 ? 1 : s.bb; probe(`${tag} ${P[op]} vs ${P[tb]} 3-bet`, hand({ n, h: op, depth: d, fmt: fk, hc, script: [raise(op, 250), { st: 0, i: tb, kind: 'raise' }] }), op); }
    }
  }
  worst.sort((a, b) => a.m - b.m);
  if (process.env.SAN_V) for (const x of worst.filter(x => x.m <= 0)) console.log('   ', x.lbl, f2(x.b), f2(x.j));
  ok(bad === 0, `2 jam best in ${bad}/${n0} spots; closest ${worst.slice(0, 3).map(x => `${x.lbl}: raise ${f2(x.b)} vs jam ${f2(x.j)}`).join(' | ')}`);
  M['2'] = { n: n0, bad, closest: worst[0] };
  console.log(`   (${lap()})`);
}

/* ================= 3. no depth cliffs ================= */
if (want(3)) {
  console.log('\n== 3. Depth cliffs: bot fold/call/raise shares of its range, 10-100bb in 1bb steps (max change in points per 1bb) ==');
  console.log('   push/fold zone excluded: pairs below 16bb, and depths where the bet faced is over half the stack');
  const LIM = 8, cfgs = [['cash', 6], ['mtt', 9], ['cash', 2], ['bubble', 4]];
  for (const [fk, n] of cfgs) {
    const s = seat(n), P = PT.POS[n], spots = [];
    for (const h of [...new Set(n === 2 ? [0] : [0, s.btn, s.sb])]) spots.push({ nr: 0, lbl: `${P[h]} RFI`, bet: 0, mk: d => [hand({ n, h, depth: d, fmt: fk }), h] });
    const op = n === 2 ? 0 : s.co;
    for (const h of n === 2 ? [1] : [...new Set([s.btn, s.bb])].filter(x => x > op)) spots.push({ nr: 1, lbl: `${P[h]} vs ${P[op]} 2.5bb`, bet: 2.5, mk: d => [hand({ n, h, depth: d, fmt: fk, script: [raise(op, 250)] }), h] });
    const o2 = n === 2 ? 0 : s.btn, t2 = n === 2 ? 1 : s.bb;
    spots.push({ nr: 2, lbl: `${P[o2]} 2.5bb vs ${P[t2]} 3-bet 10bb`, bet: 10, mk: d => [hand({ n, h: o2, depth: d, fmt: fk, script: [raise(o2, 250), raise(t2, 1000)] }), o2] });
    if (n >= 4) spots.push({ nr: 2, lbl: `CO 2.5bb vs BTN 3-bet 7.5bb`, bet: 7.5, mk: d => [hand({ n, h: s.co, depth: d, fmt: fk, script: [raise(s.co, 250), raise(s.btn, 750)] }), s.co] });
    spots.push({ nr: 3, lbl: `${P[t2]} 3-bet 10bb vs ${P[o2]} 4-bet 22bb`, bet: 22, mk: d => [hand({ n, h: t2, depth: d, fmt: fk, script: [raise(o2, 250), raise(t2, 1000), raise(o2, 2200)] }), t2] });
    for (const sp of spots) {
      const rows = [];
      for (let d = 10; d <= 100; d++) { const [G, i] = sp.mk(d); rows.push(live(G, i) ? Object.assign({ d }, freqs(G, i)) : null); }
      let mx = 0, at = '';
      for (let k = 0; k + 1 < rows.length; k++) {
        const a = rows[k], b = rows[k + 1]; if (!a || !b || a.d < 16 || sp.bet > a.d / 2) continue;
        const dd = 100 * Math.max(Math.abs(a.f - b.f), Math.abs(a.c - b.c), Math.abs(a.r - b.r));
        if (dd > mx) { mx = dd; at = `${a.d}->${b.d}bb (f/c/r ${pc(a.f)}/${pc(a.c)}/${pc(a.r)} -> ${pc(b.f)}/${pc(b.c)}/${pc(b.r)})`; }
      }
      const pick = ds => ds.map(d => rows[d - 10] ? `${d}:${pc(1 - rows[d - 10].f)}` : `${d}:-`).join(' ');
      ok(mx <= LIM, `3 ${FORMATS[fk].label} ${n}p nR${sp.nr} ${sp.lbl}: max ${mx.toFixed(1)} pts at ${at || 'n/a'} | continue ${pick([16, 22, 23, 30, 40, 41, 45, 60, 61, 100])}`);
      M[`3.${fk}${n}.${sp.lbl}`] = +mx.toFixed(2);
    }
  }
  console.log(`   (${lap()})`);
}

/* ================= 4. no pure-air river / turn auto-profit ================= */
const BOARDS = ['Kd7c2s9h3d', 'As8d4c2hJs', 'QhJd5c3s8c', 'Td9c4h2s6d', '8s7s2d4hKc', 'Ah9h5h2cJd', 'KcKd6s3h9c', '7d7h2c9sQs', 'JcTc8d3h2s', 'AsKd6c4h2d',
  'QsTs7d2c4h', '9c8d6h2sKh', 'AdQc7s5d3c', 'Jh9d3c3s8h', '6s5d2hAcKd', 'KhQd8c4s4h', 'Tc6d5s3h9h', 'Ac7d7s4c2h', '8h6c4d2sTs', 'QcJs9d6h2c', 'Kh8s3d5c7h', '4d4c9h9sAh'];
/* the hero's worst holding: the lowest 7-card hand (river) / fewest river cards where the hole cards play, then the lowest ranks (turn).
   The hand is dealt the whole 5-card board, so the hole cards avoid the preset river card on the turn too. */
function airFor(board, turn) {
  const all = C(board), b = all.slice(0, turn ? 4 : 5), used = new Set(all);
  let best = null, bk = Infinity;
  for (let x = 0; x < 52; x++) for (let y = x + 1; y < 52; y++) {
    if (used.has(x) || used.has(y)) continue;
    let key;
    if (!turn) key = PT.evalCards([x, y, ...b], 7);
    else {
      let outs = 0; for (let r = 0; r < 52; r++) { if (b.includes(r) || r === x || r === y) continue; if (PT.evalCards([x, y, ...b, r], 7) >> 20 > PT.evalCards([...b, r], 5) >> 20) outs++; }
      key = outs * 1000 + Math.max(x >> 2, y >> 2) * 13 + Math.min(x >> 2, y >> 2);
    }
    if (key < bk) { bk = key; best = [x, y]; }
  }
  return best.map(PT.cardStr).join('');
}
if (want(4)) {
  console.log('\n== 4. Pure air never auto-profits: bluff EV minus the best passive option, as a share of the pot ==');
  const n = 6, H = 3, V = 5, rv = PT.buildScript('riverValue', { h: H, v: V }, n), rc = PT.buildScript('riverCatch', { h: V, v: H }, n), tb = PT.buildScript('turnBarrel', { h: H, v: V }, n);
  const res = { bet: [], raise: [], turn: [] };
  for (const b of BOARDS) {
    const ra = airFor(b, false), ta = airFor(b, true);
    { const G = hand({ n, h: H, depth: 100, script: rv, hc: ra, board: b }); if (live(G, H) && G.street === 3) { const X = optionsLook(G, H), ch = X.rows.find(r => r.k === 'check'), pot = X.E.pot / BB;
      const bt = X.rows.filter(r => r.k !== 'check').reduce((a, r) => r.ev > a.ev ? r : a); res.bet.push({ b, h: ra, e: (bt.ev - ch.ev) / pot, lbl: bt.o.label, pot }); } }
    { const G = hand({ n, h: V, depth: 100, script: rc, hc: ra, board: b }); if (live(G, V) && G.street === 3) { const X = optionsLook(G, V), pot = X.E.pot / BB, pas = passive(X), rs = X.rows.filter(r => r.k === 'raise' || r.k === 'jam');
      if (rs.length) { const bt = rs.reduce((a, r) => r.ev > a.ev ? r : a); res.raise.push({ b, h: ra, e: (bt.ev - pas) / pot, lbl: bt.o.label, pot }); } } }
    { const G = hand({ n, h: H, depth: 100, script: tb, hc: ta, board: b }); if (live(G, H) && G.street === 2) { const X = optionsLook(G, H), ch = X.rows.find(r => r.k === 'check'), pot = X.E.pot / BB;
      const ob = X.rows.filter(r => r.k === 'raise' && r.o.to - G.players[H].committed >= 0.99 * pot * BB);
      if (ob.length) {
        const bt = ob.reduce((a, r) => r.ev > a.ev ? r : a);
        // turn "air" still has its pair outs; the property is that a zero-equity bluff of this size doesn't profit
        const zero = ob.map(r => { const B = (r.o.to - G.players[H].committed) / BB, F = r.r.pAllFold; return { r, z: (F * pot - (1 - F) * B) / pot, F, a: B / (pot + B) }; }).reduce((a, x) => x.z > a.z ? x : a);
        res.turn.push({ b: b.slice(0, 8), h: ta, e: zero.z, lbl: `${zero.r.o.label} folds ${pc(zero.F)} vs break-even ${pc(zero.a)}`, pot, edge: (bt.ev - ch.ev) / pot, elbl: bt.o.label });
      } } }
  }
  const show = (k, tol, what) => {
    const L = res[k].sort((a, b) => b.e - a.e), bad = L.filter(x => x.e > tol);
    ok(L.length >= 20 && !bad.length, `4 ${what}: ${bad.length}/${L.length} textures over ${pc(tol)} of pot; worst ${L.slice(0, 3).map(x => `${x.b} ${x.h} ${x.lbl} ${pc(x.e)}`).join(' | ')}; median ${pc(L[L.length >> 1].e)}`);
    M['4.' + k] = { n: L.length, bad: bad.length, worst: L[0] && +L[0].e.toFixed(4) };
  };
  show('bet', 0.01, 'river bluff bet (IP, checked to), lookahead rows');
  show('raise', 0.01, 'river bluff raise (OOP, facing a bet), lookahead rows');
  // the defend floor holds the range's continue at the MDF; the air hand's own blockers can move the fold a fraction of a point
  show('turn', 0.015, "turn overbet 1x pot+, a zero-equity bluff with the air hand's blockers (IP, checked to)");
  { const L = res.turn.slice().sort((a, b) => b.edge - a.edge); console.log(`   info: the same spots with the air hand's own outs: best overbet minus check ${L.slice(0, 3).map(x => `${x.b} ${x.h} ${x.elbl} ${pc(x.edge)}`).join(' | ')}; median ${pc(L[L.length >> 1].edge)}`); }
  // the bettor's bluff share should not fall as the bet grows past 2x pot
  const strat = fs.readFileSync(path.join(D, 'js', 'strategy.js'), 'utf8'), src = strat.match(/function bluffShare\([^]*?\n/)[0];
  const bluffShare = vm.runInNewContext(src + ';bluffShare', { Math });
  const fs_ = [0.5, 1, 1.5, 2, 2.5, 3, 4, 6], row = fs_.map(f => bluffShare(f, 3));
  const mono = row.every((x, k) => !k || x >= row[k - 1] - 1e-9);
  ok(mono, `4 river bluffShare(f) never falls with size: ${fs_.map((f, k) => `${f}x ${pc(row[k])}`).join(' ')} (balanced f/(1+2f): 3x ${pc(3 / 7)}, 6x ${pc(6 / 13)})`);
  const Fl = PT.PF.defFloor; ok(Fl[3] >= 1 && Fl[2] >= 1, `4 defFloor turn ${Fl[2]} river ${Fl[3]} (both full MDF against a heads-up bet)`);
  console.log(`   (${lap()})`);
}

/* ================= 5. exact unequal-stack checks ================= */
function contShare(c, q, hero) { // calls / (calls + folds) over the hero's blockers, as the engine reads a caller
  const w = PT.rangeOf(c, q, 'base'), pol = PT.policyFor(c, q, 'base'), av = PT.availCounts(hero[0], hero[1]);
  let f = 0, k = 0; for (let x = 0; x < 169; x++) { const m = w[x] * av[x]; f += m * pol.p[x * 3]; k += m * pol.p[x * 3 + 1]; }
  return k / (k + f);
}
/* evaluates one option alone, logging every bubble-factor lookup the hero's EV makes */
function bfCalls(G, h, to) {
  const E = PT.evaluate(G, h), k = E.opts.findIndex(o => o.kind === 'raise' && o.to === to);
  if (k >= 0) { E.opts.splice(k, 1); for (const a of E.asms) E.res[a].splice(k, 1); }
  const orig = PT.bfAt, log = [];
  PT.bfAt = function (GG, i, j, lose, win) { if (i === h && GG === G) log.push({ j, lose, win }); return orig.apply(this, arguments); };
  try { const o = PT.evalCustom(G, h, E, to); return { log, r: E.res.base[E.opts.indexOf(o)] }; } finally { PT.bfAt = orig; }
}
if (want(5)) {
  console.log('\n== 5. Exact unequal-stack checks ==');
  const coSpot = (hc, stacks, folds, fmt) => {
    const G = hand({ n: 6, h: 2, stacks, hc, fmt: fmt || 'cash', seed: 11 });
    for (const i of folds) G.players[i].folded = true;
    const to = PT.legal(G, 2).maxTo, E = PT.evaluate(G, 2), r = E.res.base[E.opts.findIndex(o => o.to === to)];
    return { G, r, c: PT.hypoAct(G, 2, 'raise', to) };
  };
  for (const hc of ['2s2h', 'AhKc']) {
    const { G, r, c } = coSpot(hc, [100, 100, 60, 60, 100, 12], [4]);
    const pB = contShare(c, 3, G.players[2].hand), pS = contShare(c, 5, G.players[2].hand), P0 = (1 - pB) * (1 - pS);
    const want_ = (pB * 6000 + (1 - pB) * pS * 1200) / (1 - P0);
    ok(Math.abs(r.lose - want_) <= 5, `5 ${hc} CO 60bb jam, BTN 60bb + BB 12bb behind: risk billed ${(r.lose / BB).toFixed(3)}bb = expected ${(want_ / BB).toFixed(3)}bb`);
  }
  { const { r } = coSpot('AhKc', [100, 100, 60, 60, 100, 12], [3, 4]); ok(r.A === 1200 && r.lose === 1200, `5 only the 12bb BB can call: billed ${r.lose / BB}bb (expected 12)`); }
  { const { r } = coSpot('AhKc', [100, 100, 60, 60, 100, 60], [4]); ok(r.A === 6000 && Math.abs(r.lose - 6000) < 1e-6, `5 everyone covers: billed ${(r.lose / BB).toFixed(2)}bb (expected 60)`); }
  { const G = hand({ n: 6, h: 2, stacks: [10, 100, 100, 100, 100, 100], hc: 'AhQh', script: [jam(0)], seed: 12 }), E = PT.evaluate(G, 2), r = E.res.base[E.opts.findIndex(o => o.kind === 'call')];
    ok(r.A === 1000 && Math.abs(r.lose - 1000) < 1e-6, `5 call of a 10bb jam, 100bb behind: billed ${(r.lose / BB).toFixed(2)}bb (expected 10)`); }
  // per-caller bubble factor: each caller is billed its own capped risk (FT, CO 30bb jams into BTN 12 / SB 20 / BB 55)
  { const G = hand({ n: 6, h: 2, stacks: [40, 25, 30, 12, 20, 55], hc: 'AhKc', fmt: 'ft', seed: 13 }), to = PT.legal(G, 2).maxTo, { log } = bfCalls(G, 2, to);
    const h0 = G.players[2].total, hT = G.players[2].committed + G.players[2].stack, exp = {};
    for (const j of [3, 4, 5]) exp[j] = Math.max(0, Math.min(hT, G.players[j].total + G.players[j].stack) - h0);
    const seen = {}; for (const x of log) if (exp[x.j] !== undefined && !(x.j in seen)) seen[x.j] = x.lose;
    const good = [3, 4, 5].every(j => seen[j] === exp[j]);
    ok(good, `5 FT CO 30bb jam: per-caller bubble-factor risk ${[3, 4, 5].map(j => `${PT.POS[6][j]} ${seen[j] !== undefined ? seen[j] / BB : '?'}bb (want ${exp[j] / BB})`).join(', ')}`);
    M['5.bfRisk'] = seen; }
  // an effective all-in reads as the jam (heads-up 60bb vs a 20bb BB)
  { const read = {}, evs = {};
    for (const to of [250, 2000, 6000]) {
      const G = hand({ n: 2, h: 0, stacks: [60, 20], hc: '9h8h', seed: 5 }), E = PT.evaluate(G, 0), o = to === 6000 ? E.opts.find(x => x.to === 6000) : PT.evalCustom(G, 0, E, to);
      evs[to] = E.res.base[E.opts.indexOf(o)].ev; read[to] = PT.rangeWidth(PT.hypoAct(G, 0, 'raise', to).trk.base[0]);
    }
    ok(Math.abs(read[2000] - read[6000]) < 1e-6 && Math.abs(evs[2000] - evs[6000]) < 0.01, `5 HU 60bb vs 20bb: raise to 20bb reads ${pc(read[2000])} = jam ${pc(read[6000])}, EV ${f2(evs[2000])} = ${f2(evs[6000])}`); }
  console.log(`   (${lap()})`);
}

/* ================= 6. ICM ================= */
/* 4-handed bubble, 20bb each: hero and villain have 10bb in from earlier streets, the villain shoves its last 10bb on the flop */
function bubbleState() {
  const seats = [0, 1, 2, 3].map(i => ({ name: 'P' + i, type: i === 3 ? 'hero' : 'reg', stack: 2000 }));
  const G = PT.createHand({ format: 'mtt', stage: 'bubble', prizes: PT.PRIZES.bubble4, script: null, heroCards: C('AhQh'), board: C('Kd7c2s') }, seats);
  G.deadAnte = 0;
  for (const p of G.players) { p.committed = 0; p.total = 0; p.stack = 2000; p.allIn = false; p.acted = false; p.folded = false; }
  const h = 3, v = 0, H = G.players[h], Vp = G.players[v];
  G.players[1].folded = G.players[2].folded = true;
  G.street = 1; G.board = C('Kd7c2s');
  H.total = 1000; H.stack = 1000;
  Vp.total = 2000; Vp.committed = 1000; Vp.stack = 0; Vp.allIn = true; Vp.acted = true;
  G.curBet = 1000; G.lastRaise = 1000; G.nRaises = 1; G.raiseSeq = 1; Vp.actedSeq = 1; G.aggressor = v; G.lastAgg = v; G.toAct = h; G.phase = 'live'; G.bfC = new Map();
  return { G, h, v };
}
if (want(6)) {
  console.log('\n== 6. ICM ==');
  const P = PT.PRIZES.bubble4, ev = st => PT.icm(st, P);
  const eF = ev([10, 30, 20, 20].map(x => x * BB))[0], eW = ev([40, 0, 20, 20].map(x => x * BB))[0], eL = ev([0, 40, 20, 20].map(x => x * BB))[0];
  const bfRef = ((eF - eL) / 10) / ((eW - eF) / 30), needRef = (eF - eL) / (eW - eL);
  console.log(`   reference ICM: EV(fold) ${eF.toFixed(4)} EV(win) ${eW.toFixed(4)} EV(lose) ${eL.toFixed(4)} -> BF ${bfRef.toFixed(3)}, e* ${pc(needRef)}`);
  { const { G, h, v } = bubbleState(), bf = PT.bfAt(G, h, v, 1000, 3000);
    ok(Math.abs(bf - 2.04) < 0.01, `6 bfAt(hero, villain, lose 10bb, win 30bb) = ${bf.toFixed(3)} (want 2.04)`); M['6.bf'] = +bf.toFixed(4); }
  { const { G, h } = bubbleState(), E = PT.evaluate(G, h);
    ok(Math.abs(E.BF - 2.04) < 0.01 && Math.abs(E.need - 0.404) < 0.003, `6 evaluate on that call: BF ${E.BF.toFixed(3)}, need ${pc(E.need)} (want 2.04 / 40.4%), pot ${E.pot / BB}bb, call ${E.toCall / BB}bb`); M['6.need'] = +E.need.toFixed(4); }
  // bots tighten on the bubble
  { const open = fk => freqs(hand({ n: 4, h: 1, depth: 20, fmt: fk }), 1).r, oB = open('bubble'), oC = open('mtt');
    ok(oB <= 0.92 * oC, `6 BTN 20bb open 4-handed: bubble ${pc(oB)} vs chip-EV ${pc(oC)} (ratio ${(oB / oC).toFixed(2)}, want <= 0.92)`); M['6.open'] = [oB, oC]; }
  { const cl = fk => freqs(hand({ n: 4, h: 3, depth: 20, fmt: fk, script: [jam(1)] }), 3).c, cB = cl('bubble'), cC = cl('mtt');
    ok(cB <= 0.8 * cC, `6 BB calls a BTN 20bb shove: bubble ${pc(cB)} vs chip-EV ${pc(cC)} (ratio ${(cB / cC).toFixed(2)}, want <= 0.80)`); M['6.call'] = [cB, cC]; }
  { const sc = PT.buildScript('riverCatch', { h: 3, v: 1 }, 4), dfn = fk => { const G = hand({ n: 4, h: 3, depth: 40, fmt: fk, script: sc, board: 'Kd7c2s9h3d' }); return live(G, 3) && G.street === 3 ? freqs(G, 3) : null; };
    const dB = dfn('bubble'), dC = dfn('mtt');
    ok(dB && dC && 1 - dB.f <= 0.92 * (1 - dC.f), `6 BB defends a river bet 4-handed 40bb: bubble ${dB ? pc(1 - dB.f) : '-'} vs chip-EV ${dC ? pc(1 - dC.f) : '-'} (want ratio <= 0.92)`); M['6.river'] = [dB && 1 - dB.f, dC && 1 - dC.f]; }
  // heads-up ICM is linear in chips: BF exactly 1
  { const G = hand({ n: 2, h: 0, stacks: [30, 10], fmt: 'hu', hc: 'AhKc' }), xs = [PT.bfAt(G, 0, 1, 1000, 1150), PT.bfAt(G, 1, 0, 1000, 1150), PT.bfAt(G, 0, 1, 900, 1000), PT.bfAt(G, 1, 0, 50, 150)];
    const E = PT.evaluate(G, 0);
    ok(xs.every(x => x === 1) && E.BF === 1, `6 heads-up final: bfAt ${xs.join(', ')}, evaluate BF ${E.BF} (all must be exactly 1)`); }
  /* ICM push/fold Nash reference for the bubble steals that section 1 reports for information: SB vs BB, 4 equal stacks,
     1bb BB ante. Fictitious play on the 169-class push / call ranges with ICM payoffs; then the bots' BB call rate against
     a hero SB shove is compared with the Nash call rate. A BB that calls much less than Nash would overpay trash steals. */
  for (const S of [14, 18, 22]) {
    const icmB = st => PT.icm(st.map(x => x * BB), P), sz = c => PT.classSize(c);
    const stF = [S, S, S + 2, S - 2], stW = [S, S, 2 * S, 0], stL = [S, S, 1, 2 * S - 1]; // BB folds / SB wins / BB wins
    const push = new Float64Array(169).fill(0.5), call = new Float64Array(169).fill(0.5);
    const eF = icmB(stF), eW = icmB(stW), eL = icmB(stL), eFS = icmB([S, S, S - 0.5, S + 0.5]); // SB folds: the BB takes the 0.5
    for (let it = 1; it <= 300; it++) {
      const eqB = PT.eqVsRangeAll(Float32Array.from(push));
      for (let c = 0; c < 169; c++) { const br = eqB[c] * eL[3] + (1 - eqB[c]) * eW[3] > eF[3] ? 1 : 0; call[c] += (br - call[c]) / (it + 1); }
      const eqS = PT.eqVsRangeAll(Float32Array.from(call)); let pc0 = 0; for (let c = 0; c < 169; c++) pc0 += call[c] * sz(c) / 1326;
      for (let c = 0; c < 169; c++) { const ePush = (1 - pc0) * eF[2] + pc0 * (eqS[c] * eW[2] + (1 - eqS[c]) * eL[2]), br = ePush > eFS[2] ? 1 : 0; push[c] += (br - push[c]) / (it + 1); }
    }
    let wp = 0, wc = 0; for (let c = 0; c < 169; c++) { wp += push[c] * sz(c); wc += call[c] * sz(c); }
    const nashCall = wc / 1326, nashPush = wp / 1326;
    const G = hand({ n: 4, h: 2, depth: S, fmt: 'bubble', hc: '7h2c' }), X = options(G, 2), j = X.rows.find(r => r.k === 'jam'), engCall = 1 - j.r.pAllFold, ratio = engCall / nashCall;
    const msg = `6 bubble SB ${S}bb shove: bots' BB calls ${pc(engCall)} vs ICM Nash ${pc(nashCall)} (Nash SB pushes ${pc(nashPush)}); ratio ${ratio.toFixed(2)}, hero 72o shove ${f2(j.ev)}bb`;
    // at 15bb and under the bots play the solved push/fold game (pushfold_cfr.js), so their calls must match this
    // independent fictitious-play Nash closely; above it they must stay near it
    if (S <= 15) ok(ratio >= 0.9 && ratio <= 1.1 && X.E.method === 'Push/fold CFR', msg + ` (want 0.9-1.1; graded by ${X.E.method})`); else ok(ratio >= 0.7 && ratio <= 1.3, msg + ' (want 0.7-1.3)');
    M['6.nash' + S] = { engCall, nashCall, nashPush };
  }
  console.log(`   (${lap()})`);
}

/* ================= 7. squeeze cold-caller, cold 4-bet, 16bb limper ================= */
if (want(7)) {
  console.log('\n== 7. Squeeze cold-caller, cold 4-bet defence, 16bb limper ==');
  const TOL = 0.05;
  for (const [fk, n, d] of [['cash', 6, 100], ['mtt', 9, 40]]) {
    const s = seat(n), P = PT.POS[n], tag = `${FORMATS[fk].label} ${n}p ${d}bb`;
    for (const h of [s.bb, s.sb]) {
      const G = hand({ n, h, depth: d, fmt: fk, hc: '7h2c', script: [raise(s.co, 250), call(s.btn)] });
      if (!live(G, h)) continue;
      const X = options(G, h), rs = X.rows.filter(r => r.k === 'raise' || r.k === 'jam'), bt = rs.reduce((a, r) => r.ev > a.ev ? r : a), edge = bt.ev - passive(X);
      const sq = X.rows.filter(r => r.k === 'raise').pop(), c = PT.hypoAct(G, h, 'raise', sq.o.to), fc = freqs(c, s.btn), fo = freqs(c, s.co);
      ok(edge <= TOL, `7 ${tag} ${P[h]} squeeze 72o over CO 2.5bb + BTN call: best ${bt.o.label} edge ${f2(edge)}bb`);
      ok(1 - fc.f >= 0.25 && 1 - fc.f <= 0.7, `7 ${tag} BTN cold-caller vs ${P[h]} squeeze to ${sq.o.to / BB}bb: continues ${pc(1 - fc.f)} of its range (call ${pc(fc.c)}, 4-bet ${pc(fc.r)}); opener ${pc(1 - fo.f)}; want 25-70%`);
      M[`7.sq.${fk}.${P[h]}`] = { edge: +edge.toFixed(3), cont: +(1 - fc.f).toFixed(3) };
    }
    // a player who has not acted, facing a 4-bet: premiums only
    { const G = hand({ n, h: s.btn, depth: d, fmt: fk, script: [raise(0, 250), raise(1, 750), raise(s.co, 1800)] }), f = live(G, s.btn) ? freqs(G, s.btn) : null;
      ok(f && 1 - f.f >= 0.012 && 1 - f.f <= 0.03, `7 ${tag} BTN unacted facing a cold 4-bet (UTG open, ${P[1]} 3-bet, CO 4-bet 18bb): continues ${f ? pc(1 - f.f) : 'n/a'} of hands (want ~1.5-2.5%)`); M[`7.cold4.${fk}`] = f && +(1 - f.f).toFixed(4); }
  }
  for (const [fk, n] of [['mtt', 9], ['cash', 6]]) {
    const s = seat(n), P = PT.POS[n], tag = `${FORMATS[fk].label} ${n}p 16bb`;
    const G = hand({ n, h: s.bb, depth: 16, fmt: fk, hc: '7h2c', script: [call(s.btn)] });
    if (!live(G, s.bb)) { ok(false, `7 ${tag} limp spot did not reach the BB`); continue; }
    const X = options(G, s.bb), rs = X.rows.filter(r => r.k === 'raise' || r.k === 'jam'), bt = rs.reduce((a, r) => r.ev > a.ev ? r : a), edge = bt.ev - passive(X);
    ok(edge <= TOL, `7 ${tag} BB iso 72o over a BTN limp: best ${bt.o.label} edge ${f2(edge)}bb over check`);
    for (const r of rs) {
      const c = PT.hypoAct(G, s.bb, 'raise', r.o.to), f = freqs(c, s.btn), cont = 1 - f.f;
      ok(cont >= 0.3 && cont <= 0.9, `7 ${tag} BTN limper vs BB ${r.o.label}: continues ${pc(cont)} of its limp range (call ${pc(f.c)}, raise ${pc(f.r)}); want 30-90% (PF.limpHi caps it at 88%)`);
      M[`7.limp.${fk}.${r.o.to}`] = +cont.toFixed(3);
    }
  }
  /* 4-bet bluffs: the opener's 4-bets facing a 3-bet hold 25-35% blocker bluffs (the BLUFF4 tiers: A5s-A2s, K5s-K2s,
     Q5s-Q2s), from a tight UTG open to a heads-up button. */
  const B4 = ['A5s', 'A4s', 'A3s', 'A2s', 'K5s', 'K4s', 'K3s', 'K2s', 'Q5s', 'Q4s', 'Q3s', 'Q2s'].map(PT.parseClass), shares = [];
  for (const fk of ['cash', 'mtt']) for (const [n, op, tb, nm] of [[6, 0, 5, 'UTG vs BB'], [6, 2, 3, 'CO vs BTN'], [6, 3, 5, 'BTN vs BB'], [6, 4, 5, 'SB vs BB'], [2, 0, 1, 'HU BTN vs BB']]) for (const d of [40, 60, 100]) {
    const G = hand({ n, h: op, depth: d, fmt: fk, hc: '7h2c', script: [raise(op, 250), { st: 0, i: tb, kind: 'raise' }] });
    if (!live(G, op)) { ok(false, `7 4-bet bluffs: ${fk} ${nm} ${d}bb did not reach the opener`); continue; }
    const pol = PT.policyFor(G, op, 'base'), w = PT.rangeOf(G, op, 'base'); let all = 0, bl = 0;
    for (let x = 0; x < 169; x++) { const r = w[x] * PT.classSize(x) * pol.p[x * 3 + 2]; all += r; if (B4.includes(x)) bl += r; }
    shares.push({ lbl: `${FORMATS[fk].label} ${nm} ${d}bb`, s: bl / all });
  }
  const sLo = shares.reduce((a, x) => x.s < a.s ? x : a), sHi = shares.reduce((a, x) => x.s > a.s ? x : a);
  ok(sLo.s >= 0.25 && sHi.s <= 0.35, `7 4-bet bluff share of the opener's 4-bets, ${shares.length} spots: ${pc(sLo.s)} (${sLo.lbl}) to ${pc(sHi.s)} (${sHi.lbl}); want 25-35%`);
  M['7.b4'] = shares.map(x => [x.lbl, +x.s.toFixed(3)]);
  console.log(`   (${lap()})`);
}

/* ================= 8. hostile backup input and UI guards ================= */
if (want(8)) {
  console.log('\n== 8. Hostile backup input and UI guards ==');
  const app = fs.readFileSync(path.join(D, 'js', 'app.js'), 'utf8'), views = fs.readFileSync(path.join(D, 'js', 'views.js'), 'utf8');
  const grab = (src, re) => (src.match(re) || [''])[0];
  const end = 'return { hand, run };\n})();', i0 = views.indexOf('const BK = (() => {'), i1 = views.indexOf(end);
  const ctxBox = { PT, Date, Math, JSON, Number, Set, Object, Array, String, RegExp, isFinite, parseInt };
  const BK = vm.runInNewContext([grab(app, /const VRANK = .*;/), grab(app, /const KIND = .*;/), grab(app, /const DRILL = .*;/), grab(views, /const OPP = .*;/), views.slice(i0, i1 + end.length), 'BK'].join('\n'), ctxBox);
  const J = x => JSON.parse(JSON.stringify(x));
  PT.seed(3);
  const G9 = PT.createHand({ format: 'cash', script: null }, Array.from({ length: 9 }, (_, i) => ({ name: 'P' + i, type: i ? 'reg' : 'hero', stack: 10000 }))); PT.dealHoles(G9);
  const hd = PT.handData(G9), dec = n => ({ ctx: 'Flop: facing a bet', loss: 0, st: 1, v: 'best', ch: 'Call', best: 'Call', hi: 0, g: { v: 'best', opts: [{ label: 'Call', kind: 'call', ev: 0 }], facts: { n } } });
  const base = () => ({ id: 'h_hostile', t: 1, mode: 'random', fmt: 'cash', n: 9, dec: [dec(9)], hand: J(hd) });
  ok([null, 42, 'x', [], {}, { id: '../etc/passwd', dec: [dec(6)] }, { id: 'ok', dec: [] }].every(x => BK.hand(x) === null), '8 non-objects, path-like ids and empty decision lists are rejected');
  { const x = base(); x.n = 1e9; x.dec[0].g.facts.n = 1e9; x.icm = 1e9; const b = BK.hand(x); ok(b.n === 9 && b.dec[0].g.facts.n === 9 && b.icm === 9, `8 seat counts capped at 9: n ${b.n}, facts.n ${b.dec[0].g.facts.n}, icm ${b.icm}`); }
  { const x = base(); x.hand.cfg.prizes = Array(40).fill(0.02); const b = BK.hand(x); ok(b.hand && b.hand.cfg.prizes.length <= 9, `8 prizes capped at 9 places (got ${b.hand && b.hand.cfg.prizes.length})`); }
  { const x = base(); x.hand.cfg.prizes = [NaN, 'x', -5, 7, '0.3', null, Infinity]; const b = BK.hand(x), p = b.hand.cfg.prizes; ok(p.every(v => typeof v === 'number' && v >= 0 && v <= 1), `8 junk prizes cleaned to [${p.join(', ')}]`); }
  { const x = base(); x.hand.seats = Array.from({ length: 12 }, () => ({ name: 'X', type: 'reg', stack: 1 })); const b = BK.hand(x); ok(b && !b.hand, '8 12-seat hand data is dropped'); }
  { const x = base(); x.hand.hero = 99; x.hand.seats[3].stack = Infinity; x.hand.seats[4].stack = -50; x.hand.seats[5].name = 'Z'.repeat(5000);
    const b = BK.hand(x); ok(!b.hand || (b.hand.hero <= 8 && b.hand.seats[3].stack === 10000 && b.hand.seats[4].stack === 1 && b.hand.seats[5].name.length <= 24), `8 hero index, Infinity / negative stacks and long names clamped (${b.hand ? `hero ${b.hand.hero}, stacks ${b.hand.seats[3].stack}/${b.hand.seats[4].stack}, name ${b.hand.seats[5].name.length}` : 'dropped'})`); }
  { const x = base(); x.note = 'n'.repeat(1e5); x.label = 'l'.repeat(1e4); x.hand.acts = Array(5000).fill({ st: 9, i: 99, kind: 'evil', to: -1 }); x.dec = Array(500).fill(dec(9));
    const b = BK.hand(x); ok(b.note.length === 2000 && b.label.length === 120 && (!b.hand || b.hand.acts.length <= 200) && b.dec.length <= 40 && (!b.hand || b.hand.acts.every(a => a.kind === 'fold' && a.st <= 3 && a.i <= 8 && a.to >= 0)), '8 long notes, labels, action and decision lists capped and cleaned'); }
  { const x = JSON.parse('{"id":"h_proto","t":1,"dec":[{"ctx":"x","g":{"opts":[{"label":"Fold","kind":"fold"}],"facts":{"__proto__":{"polluted":1}}}}],"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}}}');
    const b = BK.hand(x); ok(b && b.polluted === undefined && ({}).polluted === undefined && b.dec[0].g.facts.polluted === undefined && !Object.prototype.hasOwnProperty.call(b, 'constructor'), '8 __proto__ / constructor keys do not leak through'); }
  { const run = PT.createRun({ kind: 'sng', size: 6, struct: 'turbo', opp: 'mix', exam: false }), x = J(run);
    x.cfg.size = 50; x.tables[0].seats = Array(30).fill(1); x.tables[0].btn = 99; x.payouts = Array(500).fill(0.001); x.status = 'hacked'; x.level = 1e9; x.players = x.players.concat(Array(3000).fill({ pid: 1e9, chips: -1 }));
    const b = BK.run(x); ok(b && b.cfg.size === 9 && b.tables.every(t => t.seats.length <= 9 && t.btn <= b.cfg.size - 1) && b.payouts.length <= 200 && b.status === 'ended' && b.level < PT.LEVELS.length && b.players.length <= 1000,
      `8 run caps: size ${b && b.cfg.size}, seats ${b && Math.max(...b.tables.map(t => t.seats.length))}, btn ${b && b.tables[0].btn}, payouts ${b && b.payouts.length}, status ${b && b.status}, players ${b && b.players.length}`); }
  // UI: no doubled "Flop · Flop:" street prefix in the hand text and history rows; notes save 500ms after typing stops and on pagehide
  const ht = views.slice(views.indexOf('function handText'), views.indexOf('\n}\n', views.indexOf('function handText'))), rw = views.slice(views.indexOf('function rowHTML'), views.indexOf('\n}\n', views.indexOf('function rowHTML')));
  const raw = /STREET\[d\.st\]\} · \$\{(esc\()?d\.ctx\)?\}/;
  ok(ht.length > 0 && rw.length > 0 && !raw.test(ht) && !raw.test(rw), `8 handText / rowHTML strip the "Street: " prefix from d.ctx (raw prefix in handText: ${raw.test(ht)}, rowHTML: ${raw.test(rw)})`);
  const lbl = grab(views, /const ctxLabel = .*;/);
  if (lbl) { const f = vm.runInNewContext(lbl + ';ctxLabel', {}); ok(f('Flop: facing a bet') === 'facing a bet' && f('Preflop: BB vs open') === 'BB vs open' && f('odd') === 'odd' && f(null) === '', `8 ctxLabel('Flop: facing a bet') = '${f('Flop: facing a bet')}'`); }
  const deb = (app.match(/NOTE\.t = setTimeout\(flushNote, (\d+)\)/) || [])[1];
  ok(deb === '500' && /addEventListener\('pagehide', flushNote\)/.test(app), `8 note autosave debounce ${deb}ms (want 500), flushed on pagehide: ${/addEventListener\('pagehide', flushNote\)/.test(app)}`);
  const oi = (app.match(/nt\.oninput = [^\n]*/) || [''])[0]; ok(oi && !/toast\(/.test(oi), '8 typing a note never toasts (only the change event confirms)');
}

/* ================= 9. calibration + existing suites ================= */
if (want(9)) {
  console.log('\n== 9. Calibration bands and the existing suites ==');
  const node = process.execPath, T = __dirname, tmp = path.join(require('os').tmpdir(), 'pdt_calib_' + process.pid + '.json');
  const run = (file, a, env) => { const t = Date.now(), r = cp.spawnSync(node, [path.join(T, file), D, ...a], { encoding: 'utf8', env: Object.assign({}, process.env, env || {}), maxBuffer: 64 << 20 }); return { out: (r.stdout || '') + (r.stderr || ''), code: r.status, s: ((Date.now() - t) / 1000).toFixed(1) }; };
  { const r = run('calib.js', ['-', '1,2,3,4'], { CALIB_JSON: tmp }); let R = null; try { R = JSON.parse(fs.readFileSync(tmp, 'utf8')); fs.unlinkSync(tmp); } catch (e) { }
    if (!R) ok(false, '9 calibration did not run: ' + r.out.slice(-300));
    else {
      const def = m => 1 - m.fold, tg = [0, 1, 2, 3, 4].map(h => PT.rfiWidth(5 - h, 6, false));
      ok(def(R.inv1) >= 0.45 && def(R.inv1) <= 0.65, `9 BB vs BTN 2.5bb defends ${pc(def(R.inv1))} (45-65%)`);
      ok(def(R.inv2) >= 0.24 && def(R.inv2) <= 0.40, `9 BB vs UTG 2.5bb defends ${pc(def(R.inv2))} (24-40%)`);
      ok(def(R.inv3) >= 0.12 && def(R.inv3) <= 0.25, `9 SB vs BTN 2.5bb continues ${pc(def(R.inv3))} (12-25%)`);
      const rfi = [0, 1, 2, 3, 4].map(h => R['rfi' + h]);
      ok(rfi.every((x, h) => Math.abs(x - tg[h]) <= 0.04), `9 RFI vs targets (+-4 pts): ${rfi.map((x, h) => `${PT.POS[6][h]} ${pc(x)}/${pc(tg[h])}`).join(' ')}`);
      M['9.calib'] = { inv1: def(R.inv1), inv2: def(R.inv2), inv3: def(R.inv3), rfi };
    } }
  { const r = run('t_runs.js', []); ok(r.code === 0 && !/MISMATCH|Error|NaN/.test(r.out), `9 t_runs (bot replays): exit ${r.code}, mismatches ${(r.out.match(/MISMATCH/g) || []).length} (${r.s}s)`); }
  { const r = run('t_runs.js', ['11', 'eval']); ok(r.code === 0 && !/MISMATCH|Error|NaN/.test(r.out), `9 t_runs eval: exit ${r.code}, mismatches ${(r.out.match(/MISMATCH/g) || []).length} (${r.s}s)`); }
  { const r = run('t_post.js', []); ok(r.code === 0 && !/NaN|hand over early|Error/.test(r.out), `9 t_post: exit ${r.code}, ${(r.out.match(/^==/gm) || []).length} spots (${r.s}s)`); }
  { const r = run('t_stress.js', ['300', '7']), errs = (r.out.match(/^errors (.*)$/m) || [])[1], mm = (r.out.match(/chip mismatches (\d+)/) || [])[1];
    ok(r.code === 0 && errs === '{}' && mm === '0', `9 t_stress 300 hands: errors ${errs}, chip mismatches ${mm} (${r.s}s)`); }
  for (const f of ['assert_p3.js', 'assert_p4.js', 'assert_p6.js']) { if (!fs.existsSync(path.join(T, f))) continue; const r = run(f, []), tail = (r.out.match(/(\d+) passed, (\d+) failed/) || []); ok(r.code === 0, `9 ${f}: exit ${r.code} ${tail[0] || ''}${r.code ? ' | ' + (r.out.match(/^FAIL.*$/gm) || []).slice(0, 3).join(' | ') : ''} (${r.s}s)`); }
}

console.log(`\n${pass} passed, ${fail} failed (${lap()})`);
if (fail) { console.log('Failures:'); for (const f of failed) console.log('  - ' + f.slice(0, 220)); }
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ pass, fail, failed, metrics: M }, null, 1));
process.exitCode = fail ? 1 : 0;
