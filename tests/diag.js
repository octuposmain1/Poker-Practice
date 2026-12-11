/* Phase 1 diagnostic for the third-party audit. Loads the trainer's modules from argv[2] unchanged.
   Usage: node diag.js <project dir> [section] */
const dir = process.argv[2], only = process.argv[3];
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs'].forEach(f => require(dir + '/js/' + f + '.js'));
const PT = globalThis.PT, BB = 100;
PT.initStrategy();
const C = s => PT.parseCards(s);
const cls = s => PT.parseClass(s);
const f2 = x => (x >= 0 ? '+' : '') + x.toFixed(2);
const pc = x => (x * 100).toFixed(1) + '%';
const sec = (k, t) => { if (only && only !== k) return false; console.log('\n=== ' + t + ' ==='); return true; };
function combosOf(c) { return PT.classIsPair(c) ? 6 : PT.classIsSuited(c) ? 4 : 12; }
function cardsFor(name) { // a concrete combo for a class name like A7o, 76s, KK
  const r = 'shdc'; const a = name[0], b = name[1];
  if (a === b) return C(a + 's' + b + 'h');
  return C(name[2] === 's' ? a + 's' + b + 's' : a + 's' + b + 'h');
}
function seats6(heroIdx, extra) {
  return Array.from({ length: 6 }, (_, i) => ({ name: i === heroIdx ? 'You' : 'V' + i, type: i === heroIdx ? 'hero' : 'reg', stack: (extra && extra[i] || 100) * BB }));
}
function toHero(G) { let g = 0; while (!G.over && g++ < 80) { const a = PT.stepAction(G); if (!a) break; PT.act(G, a.i, a.kind, a.to); } return G; }
function optEV(E, pred) { const i = E.opts.findIndex(pred); return i < 0 ? null : { i, ev: E.res.base[i].ev, r: E.res.base[i] }; }

/* 1. BB vs BTN 2.5bb open */
if (sec('bbdef', '1. BB vs BTN 2.5bb open, 100bb 6-max cash')) {
  const script = [{ st: 0, i: 0, kind: 'fold' }, { st: 0, i: 1, kind: 'fold' }, { st: 0, i: 2, kind: 'fold' }, { st: 0, i: 3, kind: 'raise', to: 250 }, { st: 0, i: 4, kind: 'fold' }];
  const mk = hand => toHero(PT.createHand({ format: 'cash', script, heroCards: cardsFor(hand) }, seats6(5)));
  for (const hand of ['A7o', 'K9o', '76s']) {
    const G = mk(hand), E = PT.evaluate(G, 5);
    const call = optEV(E, o => o.kind === 'call'), best3 = E.opts.map((o, i) => ({ o, ev: E.res.base[i].ev })).filter(x => x.o.kind === 'raise').sort((a, b) => b.ev - a.ev)[0];
    const r = call.r, raw = r.share, realized = Math.min(1, r.R * raw);
    const potC = r.potCalled / BB, A = 1.5; // hero adds 1.5bb to call
    const needRaw = A / potC; // fraction of final pot needed
    console.log(`${hand}: raw eq vs BTN range ${pc(raw)}  rPre ${r.R.toFixed(3)}  realized ${pc(realized)}  need ${pc(needRaw)} of a ${potC.toFixed(1)}bb pot | EV call ${f2(call.ev)}  fold +0.00  best 3-bet ${best3.o.label} ${f2(best3.ev)}  raw eq needed at this R: ${pc(needRaw / r.R)}`);
  }
  // policy continue vs engine continue across all 169 classes
  const G0 = mk('AA'), pol = PT.policyFor(G0, 5, 'base');
  let cont = 0, call = 0, rai = 0, eng = 0, engCall = 0, tot = 0;
  for (let c = 0; c < 169; c++) {
    const n = combosOf(c); tot += n;
    cont += n * (pol.p[c * 3 + 1] + pol.p[c * 3 + 2]); call += n * pol.p[c * 3 + 1]; rai += n * pol.p[c * 3 + 2];
    const nm = PT.className(c); const G = mk(nm), E = PT.evaluate(G, 5);
    const bestI = E.res.base.reduce((b, x, i) => x.ev > E.res.base[b].ev ? i : b, 0);
    if (E.opts[bestI].kind !== 'fold') { eng += n; if (E.opts[bestI].kind === 'call') engCall += n; }
  }
  const v = PT.preView(G0, 5);
  console.log(`prePolicy (balanced BB): continue ${pc(cont / tot)} (call ${pc(call / tot)}, 3-bet ${pc(rai / tot)}); BTN width read wa=${(v.aggWidth).toFixed(3)} -> cw target ${Math.min(0.6, 0.23 + 0.75 * v.aggWidth).toFixed(3)}`);
  console.log(`evaluate() grades a non-fold best for ${pc(eng / tot)} of BB combos (call best ${pc(engCall / tot)}, 3-bet best ${pc((eng - engCall) / tot)})`);
}

/* 2. BB option in a limped pot */
if (sec('limp', '2. BB option in a limped pot (BTN limps, SB folds)')) {
  const script = [{ st: 0, i: 0, kind: 'fold' }, { st: 0, i: 1, kind: 'fold' }, { st: 0, i: 2, kind: 'fold' }, { st: 0, i: 3, kind: 'call' }, { st: 0, i: 4, kind: 'fold' }];
  const orig = PT.rPre;
  for (const hand of ['72o', 'K9o', '76s', 'AJo', 'QQ']) {
    const G = toHero(PT.createHand({ format: 'cash', script, heroCards: cardsFor(hand) }, seats6(5)));
    const roles = [];
    PT.rPre = (c, ip, eq, spr, n, role) => { roles.push(role); return orig(c, ip, eq, spr, n, role); };
    const E = PT.evaluate(G, 5);
    PT.rPre = (c, ip, eq, spr, n, role) => orig(c, ip, eq, spr, n, role === 'limp' ? 'call' : role);
    const E2 = PT.evaluate(G, 5);
    PT.rPre = orig;
    const chk = optEV(E, o => o.kind === 'check'), chk2 = optEV(E2, o => o.kind === 'check');
    const rs = E.opts.map((o, i) => ({ o, ev: E.res.base[i].ev })).filter(x => x.o.kind === 'raise').sort((a, b) => b.ev - a.ev)[0];
    console.log(`${hand}: check EV ${f2(chk.ev)} (R ${chk.r.R.toFixed(3)}, role seen: ${[...new Set(roles)].join('/')}) | check EV if not penalised ${f2(chk2.ev)} (R ${chk2.r.R.toFixed(3)}) | best raise ${rs.o.label} ${f2(rs.ev)} | gap raise-check ${f2(rs.ev - chk.ev)} -> ${f2(rs.ev - chk2.ev)}`);
  }
}

/* 3. Deep open-jam from UTG */
if (sec('jam', '3. UTG open vs 100bb open-jam, 6-max cash')) {
  for (const hand of ['AA', 'KK', 'AKs', '72o']) {
    const G = PT.createHand({ format: 'cash', heroCards: cardsFor(hand) }, seats6(0));
    const E = PT.evaluate(G, 0);
    const o25 = optEV(E, o => o.kind === 'raise' && o.to === 250), jam = optEV(E, o => o.kind === 'raise' && o.to === 10000);
    const c = PT.hypoAct(G, 0, 'raise', 10000);
    const ws = [];
    for (let j = 1; j < 6; j++) {
      const pol = PT.policyFor(c, j, 'base'); let s = 0, t = 0;
      for (let k = 0; k < 169; k++) { const n = combosOf(k); s += n * pol.p[k * 3 + 1]; t += n; }
      ws.push(s / t);
    }
    console.log(`${hand}: EV open 2.5bb ${f2(o25.ev)} | EV jam 100bb ${f2(jam.ev)} (folds through ${pc(jam.r.pAllFold)}, eq when called ${pc(jam.r.share)}) | each villain's call width vs the jam: ${ws.map(pc).join(' ')}`);
  }
  // perceived range after the jam
  const G = PT.createHand({ format: 'cash', heroCards: cardsFor('AA') }, seats6(0));
  const v = PT.preView(G, 0), jw = PT.jamWidth(v.eff, v.nb, v.ante, false);
  let val = 0; for (let c = 0; c < 169; c++) val += combosOf(c) * PT.softPct(c, jw);
  if (PT.jamAir) {
    const w = G.trk.base[0], tau = PT.jamAir(w, jw, 5); let tv = 0, tt = 0;
    for (let c = 0; c < 169; c++) { const x = w[c] * combosOf(c); tt += x; tv += x * PT.softPct(c, jw); }
    console.log(`jamWidth ${jw.toFixed(4)} -> ${val.toFixed(1)} value combos; range-normalised air tau ${tau.toFixed(5)} adds ${(tau * tt).toFixed(1)} combos (${pc(tau * tt / (tau * tt + tv))} of the perceived range is air, 5 players to respond)`);
  } else {
    const air = 1326 * 0.03;
    console.log(`jamWidth ${jw.toFixed(4)} -> ${val.toFixed(1)} value combos; tau 0.03 adds ${air.toFixed(1)} uniform combos (${pc(air / (air + val))} of the perceived range is air).`);
  }
}

/* 4. eqVsRangePost vs exact enumeration */
if (sec('eqpost', '4. eqVsRangePost on the flop vs exact turn+river enumeration')) {
  const cases = [['77 vs AA', '7s7h', 'AdAc', 'Kd9c4s'], ['K2 vs KQ', 'Kc2h', 'KhQd', 'Ks8d4c'], ['two pair vs set', 'Kc8h', '4h4d', 'Ks8d4c'], ['65s vs AsKs (both flush draws)', '6s5s', 'AsKs', 'Ts9s2d'], ['dominated FD 65s vs AsKs on 7s4sQd (OESD+FD)', '6s5s', 'AsKs', '7s4sQd']];
  for (const [nm, h, v, b] of cases) {
    const hc = C(h), vc = C(v), bd = C(b);
    const bi = PT.boardInfo(bd);
    const hk = PT.CIDX[hc[0] * 52 + hc[1]], vk = PT.CIDX[vc[0] * 52 + vc[1]];
    const w = new Float32Array(PT.NC); w[hk] = 1; const ow = new Float32Array(PT.NC); ow[vk] = 1;
    // eqVsRangePost is internal; reach it through postPolicy's facing-bet path is indirect, so recompute with the same formula
    let approx, h0 = 0, h1 = 0, p0 = 0, p1 = 0;
    if (PT.eqVsRangePost) approx = PT.eqVsRangePost(bi, w, ow)[hk];
    else { const hs = bi.hs, pot = bi.pot; h0 = hs[hk]; h1 = hs[vk]; p0 = pot[hk]; p1 = pot[vk]; approx = h0 > h1 + 1e-6 ? 1 - p1 * 0.9 : h0 < h1 - 1e-6 ? p0 * 0.9 : 0.5; }
    const dead = new Set([...hc, ...vc, ...bd]); const deck = []; for (let c = 0; c < 52; c++) if (!dead.has(c)) deck.push(c);
    let s = 0, n = 0;
    for (let i = 0; i < deck.length; i++) for (let j = i + 1; j < deck.length; j++) {
      const full = bd.concat([deck[i], deck[j]]);
      const a = PT.eval2b(hc[0], hc[1], full), z = PT.eval2b(vc[0], vc[1], full);
      s += a > z ? 1 : a === z ? 0.5 : 0; n++;
    }
    console.log(`${nm} on ${b}: model ${pc(approx)} | exact ${pc(s / n)}`);
  }
}

/* 5. postPolicy raise-size read */
if (sec('rm', '5. postPolicy rm read on a 3x raise')) {
  for (const [lbl, cb, cm] of [['facing a 3bb bet, nothing in yet', 300, 0], ['bettor (1bb in) facing a raise to 3bb', 300, 100], ['bettor (5bb in) facing a 3x raise to 15bb', 1500, 500]]) {
    const toCall = cb - cm, rTo = 3 * cb;
    const rmNow = (rTo - cm) / Math.max(1, cb - cm + toCall), rmFix = rTo / Math.max(1, cb);
    const eR = rm => 0.9 + 0.03 * Math.max(-1, Math.min(2, Math.log2(Math.max(0.5, rm) / 3)));
    console.log(`${lbl}: raise to ${rTo / BB}bb -> rm now ${rmNow.toFixed(2)} (eR ${eR(rmNow).toFixed(3)}) | rm = rTo/curBet ${rmFix.toFixed(2)} (eR ${eR(rmFix).toFixed(3)})`);
  }
}

/* 6. RNG seed */
if (sec('seed', '6. xorshift32 initial seed')) {
  const t0 = Date.now();
  const seeds = [0, 1, 2, 3, 4].map(d => ((((t0 + d) * 2654435761) ^ 0x9e3779b9) >>> 0) || 1);
  console.log('seeds        ', seeds.map(s => s.toString(16).padStart(8, '0')).join(' '));
  console.log('low 20 bits  ', seeds.map(s => (s & 0xfffff).toString(16)).join(' '), ' (0x9e3779b9 & 0xfffff =', (0x9e3779b9 & 0xfffff).toString(16) + ')');
  const set = new Set(); for (let d = 0; d < 200000; d++) set.add(((((t0 + d) * 2654435761) ^ 0x9e3779b9) >>> 0));
  console.log(`old formula: distinct seeds over 200,000 consecutive ms: ${set.size}`);
  if (require('fs').readFileSync(dir + '/js/core.js', 'utf8').includes('getRandomValues')) {
    const mix32 = h => { h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35); return (h ^ (h >>> 16)) >>> 0; };
    const s2 = new Set(); for (let d = 0; d < 200000; d++) { const t = t0 + d; s2.add(mix32(Math.imul((t >>> 0) ^ 0x9e3779b9, 2654435761) ^ Math.imul(Math.floor(t / 4294967296), 0x27d4eb2d)) || 1); }
    console.log(`this build seeds from crypto.getRandomValues (available here: ${!!(globalThis.crypto && globalThis.crypto.getRandomValues)}); its Date-only fallback (no performance.now) gives ${s2.size} distinct seeds over the same 200,000 ms`);
  }
}

/* 7. ICM bubble factor */
if (sec('icm', '7. ICM bubble factor, 4-handed bubble [0.5,0.3,0.2]')) {
  const P = [0.5, 0.3, 0.2];
  const bfL = (st, h, v, L) => { const base = PT.icm(st, P)[h]; const w = st.slice(); w[h] += L; w[v] -= L; const l = st.slice(); l[h] -= L; l[v] += L; const g = PT.icm(w, P)[h] - base, lo = base - PT.icm(l, P)[h]; return g > 1e-9 ? lo / g : 3; };
  const st = [30, 30, 60, 10];
  console.log(`stacks ${st.join('/')}bb; hero = seat 0 (30bb), villain = seat 1 (30bb)`);
  if (PT.bfAt) console.log(`  wager-aware BF used now: 2bb ${PT.bubbleFactor(st, P, 0, 1, 2).toFixed(3)} | 10bb ${PT.bubbleFactor(st, P, 0, 1, 10).toFixed(3)} | 30bb ${PT.bubbleFactor(st, P, 0, 1, 30).toFixed(3)}`);
  else console.log(`  full-stack BF used now: ${PT.bubbleFactor(st, P, 0, 1).toFixed(3)} (applied to every wager)`);
  console.log(`  reference (direct ICM): BF for a 2bb wager ${bfL(st, 0, 1, 2).toFixed(3)} | 10bb ${bfL(st, 0, 1, 10).toFixed(3)} | 30bb ${bfL(st, 0, 1, 30).toFixed(3)}`);
  const st2 = [3, 25, 60, 12];
  const bfs = [1, 2, 3].map(j => PT.bubbleFactor(st2, P, 0, j));
  console.log(`stacks ${st2.join('/')}bb; hero 3bb shoves. BF vs each: ${bfs.map(x => x.toFixed(3)).join(' ')} -> evaluate() uses max = ${Math.max(...bfs).toFixed(3)}`);
}

/* 8. Flop Monte Carlo noise */
if (sec('mc', '8. Flop EV noise: 10 evaluate() runs, 3-way flop')) {
  const script = [{ st: 0, i: 0, kind: 'fold' }, { st: 0, i: 1, kind: 'fold' }, { st: 0, i: 2, kind: 'raise', to: 250 }, { st: 0, i: 3, kind: 'call' }, { st: 0, i: 4, kind: 'fold' }, { st: 0, i: 5, kind: 'call' }, { st: 1, i: 5, kind: 'check' }];
  for (const [hand, board] of [['Td9d', 'Jd8c3s'], ['AcQh', 'Qd7s2c']]) {
    PT.seed(99);
    const G = toHero(PT.createHand({ format: 'cash', script, heroCards: C(hand), board: C(board) }, seats6(2)));
    const runs = [], ts = [];
    for (let r = 0; r < 10; r++) { PT.seed(1000 + r); const t = Date.now(); const E = PT.evaluate(G, 2); ts.push(Date.now() - t); runs.push(E); }
    const E0 = runs[0], potBB = E0.pot / BB, tol = Math.max(0.05, 0.01 * potBB);
    const bests = new Set(runs.map(E => E.opts[E.res.base.reduce((b, x, i) => x.ev > E.res.base[b].ev ? i : b, 0)].label));
    console.log(`${hand} on ${board} (pot ${potBB.toFixed(1)}bb, 'Optimal' tolerance ${tol.toFixed(2)}bb, eval ${Math.min(...ts)}-${Math.max(...ts)}ms):`);
    E0.opts.forEach((o, i) => { const xs = runs.map(E => E.res.base[i].ev), m = xs.reduce((a, b) => a + b) / xs.length, sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)); console.log(`   ${o.label.padEnd(18)} mean ${f2(m)}  sd ${sd.toFixed(3)}  range ${(Math.max(...xs) - Math.min(...xs)).toFixed(3)}`); });
    console.log(`   best option across runs: ${[...bests].join(' | ')}`);
  }
}

/* 9. Postflop scripts ending early */
if (sec('scripts', '9. Postflop spots that end before the hero acts live (50 deals each)')) {
  for (const fmt of ['cash', 'mtt']) for (const vt of ['reg', 'maniac', 'mix']) {
    const row = [];
    for (const sit of ['vsCheckRaise', 'turnBarrel', 'riverValue', 'riverCatch']) {
      let early = 0, wrong = 0;
      PT.seed(5);
      for (let k = 0; k < 50; k++) {
        const G = PT.setupSpot({ mode: 'pick', sit, format: fmt, tableSize: 6, depth: 100, stage: 'chip', villainType: vt, ante: fmt === 'mtt' });
        toHero(G);
        if (G.over || G.toAct !== G.hero) early++;
        else if (G.street !== PT.SIT.find(s => s.id === sit).street) wrong++;
      }
      row.push(`${sit} ${early}${wrong ? '+' + wrong + ' wrong street' : ''}`);
    }
    console.log(`${fmt.padEnd(4)} vs ${vt.padEnd(6)}: ${row.join(' | ')}`);
  }
}

/* 10. Run edge cases */
if (sec('runs', '10. Run edge cases')) {
  const run = PT.createRun({ kind: 'sng', size: 9, struct: 'turbo', opp: 'reg' });
  run.players.forEach((p, i) => { if (i >= 3) { p.out = 12 - i; p.chips = 0; } });
  console.log('tablePrizes, 3 left in a 9-player SNG (payouts .5/.3/.2):', JSON.stringify(PT.tablePrizes(run, 3)), '<- the spot panel prints these as the payouts');
  // hero wins: two left, villain busts
  const r2 = PT.createRun({ kind: 'sng', size: 6, struct: 'hyper', opp: 'reg' });
  r2.players.forEach((p, i) => { if (i >= 2) { p.out = 8 - i; p.chips = 0; } });
  r2.players[0].chips = 15000; r2.players[1].chips = 0; r2.players[1].out = 0;
  const fakeG = { runCtx: { order: [0, 1], bbc: PT.bbOf(r2), table: 1, n: 2 }, players: [{ stack: 15000 * 100 / PT.bbOf(r2) }, { stack: 0 }], hero: 0, results: { net: [0, 0] } };
  r2.players[1].chips = 1; // so runAfterHand sees the bust
  const ev = PT.runAfterHand(r2, fakeG, null);
  console.log('after the hero wins:', JSON.stringify({ status: r2.status, place: r2.place, left: PT.runSummary(r2).left, events: ev }));
  // simultaneous bubble bust: 4 left, 3 paid, two bust on one hand
  const r3 = PT.createRun({ kind: 'sng', size: 9, struct: 'turbo', opp: 'reg' });
  r3.players.forEach((p, i) => { if (i >= 4) { p.out = 13 - i; p.chips = 0; } });
  const ev3 = [];
  const bustList = [{ pid: 2, start: 500 }, { pid: 3, start: 800 }];
  r3.players[2].chips = 0; r3.players[3].chips = 0;
  // call the internal bust through runAfterHand with a fake hand at the hero's table
  const t = PT.heroTable(r3);
  const order = t.seats.filter(pid => pid != null && !r3.players[pid].out);
  const fake3 = { runCtx: { order, bbc: PT.bbOf(r3), table: t.id, n: order.length }, players: order.map(pid => ({ stack: pid === 2 || pid === 3 ? 0 : r3.players[pid].chips * 100 / PT.bbOf(r3) })), hero: order.indexOf(0), results: { net: order.map(() => 0) } };
  order.forEach(pid => { if (pid === 2 || pid === 3) r3.players[pid].chips = 1000; });
  const e3 = PT.runAfterHand(r3, fake3, null);
  console.log('two bust on the bubble (4 -> 2 left, 3 paid):', JSON.stringify(e3), 'bubbleBurst flag:', !!r3.bubbleBurst);
}
