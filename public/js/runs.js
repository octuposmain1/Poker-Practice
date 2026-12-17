/* Runs: cash sessions, sit & gos and multi-table tournaments played hand by hand, plus drills built from a saved hand.
   No DOM. A run is plain JSON so it can be saved and resumed. Tournament chips are absolute; each hand is converted
   to engine units (1 big blind = 100). */
(function (G) {
'use strict';
const PT = G.PT, BB = 100;
const FIRST = ['Mara', 'Theo', 'Ines', 'Kofi', 'Sana', 'Rhys', 'Yuki', 'Bram', 'Lena', 'Omar', 'Pia', 'Dov', 'Ana', 'Jun', 'Elif', 'Cass', 'Nia', 'Tomas', 'Ivo', 'Rosa', 'Ezra', 'Lior', 'Mika', 'Sol', 'Amir', 'Bea', 'Cyra', 'Dario', 'Edda', 'Femi', 'Gus', 'Hana', 'Idris', 'Jo', 'Kai', 'Lumi', 'Marek', 'Noor', 'Otto', 'Priya'];
const LET = 'ABCDEFGHJKLMNPRSTVWZ';
const STRUCT = {
  standard: { start: 100, hpl: 9, label: 'Standard', blurb: '100bb start, blinds up every 9 hands' },
  turbo: { start: 50, hpl: 6, label: 'Turbo', blurb: '50bb start, blinds up every 6 hands' },
  hyper: { start: 25, hpl: 3, label: 'Hyper', blurb: '25bb start, blinds up every 3 hands' }
};
const LEVELS = [100, 150, 200, 300, 400, 500, 600, 800, 1000, 1200, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000, 15000, 20000, 25000, 30000, 40000, 50000, 60000, 80000, 100000, 120000, 150000, 200000, 250000, 300000, 400000, 500000];
const ANTE_FROM = 2;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function names(n) {
  const f = FIRST.slice();
  for (let i = f.length - 1; i > 0; i--) { const j = PT.rint(i + 1); [f[i], f[j]] = [f[j], f[i]]; }
  const out = [];
  for (let i = 0; i < n; i++) out.push(f[i % f.length] + (i >= f.length ? ' ' + LET[((i / f.length) | 0) - 1] + '.' : ''));
  return out;
}
function payouts(kind, field, size) {
  if (kind === 'sng') return size >= 9 ? [0.5, 0.3, 0.2] : size >= 6 ? [0.65, 0.35] : [1];
  if (field <= 18) return [0.5, 0.3, 0.2];
  const paid = Math.max(3, Math.round(field * 0.15));
  const w = []; let s = 0;
  for (let k = 1; k <= paid; k++) { const x = 1 / k; w.push(x); s += x; }
  return w.map(x => x / s);
}
function createRun(c) {
  const kind = c.kind, size = c.size;
  const field = kind === 'cash' ? size : kind === 'sng' ? size : c.field;
  const nm = names(field - 1);
  const run = {
    typ: 'run', id: 'run_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), kind, cfg: Object.assign({}, c, { field }),
    t0: Date.now(), t: Date.now(), status: 'live', hands: 0, level: 0, hil: 0, heroNet: 0, bought: 0,
    stats: { nDec: 0, loss: 0, good: 0 }, graph: [], events: [], players: [], tables: [], payouts: kind === 'cash' ? [] : payouts(kind, field, size),
    place: null, prize: 0
  };
  const startChips = kind === 'cash' ? c.depth * BB : STRUCT[c.struct].start * BB;
  run.players.push({ pid: 0, name: 'You', type: 'hero', chips: startChips, out: 0 });
  // a pool run (pools.js) seats the pool's mix; otherwise each opponent's style is drawn from the lobby's choice
  const pool = PT.POOLS && PT.POOLS.get(c.pool), seatsT = pool ? PT.POOLS.seatTypes(c.pool, field - 1) : null;
  for (let i = 1; i < field; i++) run.players.push({ pid: i, name: nm[i - 1], type: seatsT ? seatsT[i - 1] : PT.randType(c.opp), chips: startChips, out: 0 });
  if (kind === 'cash') run.bought = startChips / BB;
  const nT = Math.ceil(field / size), order = run.players.map(p => p.pid);
  for (let i = order.length - 1; i > 0; i--) { const j = PT.rint(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
  for (let t = 0; t < nT; t++) run.tables.push({ id: t + 1, seats: new Array(size).fill(null), btn: PT.rint(size) });
  order.forEach((pid, k) => { const t = run.tables[k % nT]; t.seats[(k / nT) | 0] = pid; });
  run.graph.push(kind === 'cash' ? 0 : startChips / BB);
  if (kind === 'cash') run.evGraph = [0]; // cumulative EV lost after each hand, next to graph (net)
  return run;
}
const alive = run => run.players.filter(p => !p.out);
const remaining = run => run.kind === 'cash' ? run.players.length : alive(run).length;
const heroTable = run => run.tables.find(t => t.seats.includes(0));
const bbOf = run => run.kind === 'cash' ? BB : LEVELS[Math.min(run.level, LEVELS.length - 1)];
const anteOn = run => run.kind !== 'cash' && run.level >= ANTE_FROM;
function occupied(run, t) { return t.seats.map((pid, s) => ({ pid, s })).filter(x => x.pid != null && !run.players[x.pid].out); }

/* ICM payouts for the hero's table: the remaining places are grouped into one slot per player at the table.
   Far from the money this collapses to chip EV; at a final table it is exact. */
function tablePrizes(run, n) {
  if (run.kind === 'cash') return null;
  const P = run.payouts, R = remaining(run), paid = P.length;
  const on = run.kind === 'sng' ? R <= paid * 2 : R <= Math.max(Math.ceil(paid * 1.4), run.cfg.size);
  if (!on || R <= 1) return null;
  const base = R <= paid ? P[R - 1] : 0, out = [];
  for (let k = 0; k < n; k++) {
    const a = Math.floor(k * R / n) + 1, b = Math.max(a, Math.floor((k + 1) * R / n));
    let s = 0, c = 0;
    for (let pl = a; pl <= b; pl++) { s += (pl <= paid ? P[pl - 1] : 0) - base; c++; }
    out.push(c ? s / c : 0);
  }
  while (out.length && out[out.length - 1] <= 1e-9) out.pop();
  return out.length >= 2 ? out : null;
}
function stageOf(run, n) {
  if (run.kind === 'cash') return 'chip';
  const R = remaining(run);
  if (R <= run.cfg.size && tablePrizes(run, n)) return 'final';
  return tablePrizes(run, n) ? 'bubble' : 'chip';
}
function runLabel(run) {
  if (run.kind === 'cash') return `Hand ${run.hands + 1}${run.cfg.hands ? ' of ' + run.cfg.hands : ''}`;
  const bb = bbOf(run);
  return `Level ${run.level + 1} · ${bb / 2}/${bb}${anteOn(run) ? ' ante ' + bb : ''} · ${remaining(run)} left`;
}

/* Build the next hand at the hero's table. */
function runSetupHand(run) {
  const t = heroTable(run), size = run.cfg.size;
  if (run.kind === 'cash') for (const x of occupied(run, t)) {
    const p = run.players[x.pid], d = run.cfg.depth * BB;
    if (p.chips < d) { if (p.pid === 0) run.bought += (d - p.chips) / BB; p.chips = d; }
  }
  let occ = occupied(run, t);
  // move the button to the next occupied seat
  let b = t.btn;
  for (let k = 1; k <= size; k++) { const s = (t.btn + k) % size; if (t.seats[s] != null && !run.players[t.seats[s]].out) { b = s; break; } }
  t.btn = b;
  const cw = [];
  for (let k = 0; k < size; k++) { const s = (b + k) % size, pid = t.seats[s]; if (pid != null && !run.players[pid].out) cw.push(pid); }
  const order = cw.length === 2 ? cw : cw.slice(3).concat(cw.slice(0, 3));
  const bbc = bbOf(run), n = order.length;
  const seats = order.map(pid => { const p = run.players[pid]; return { name: p.name, type: p.type, stack: Math.max(1, Math.round(p.chips * BB / bbc)), pid }; });
  const prizes = tablePrizes(run, n);
  const cfg = { format: run.kind === 'cash' ? 'cash' : 'mtt', stage: stageOf(run, n), ante: anteOn(run), prizes, script: null, rake: run.kind === 'cash' ? run.cfg.rake || null : null };
  const Gm = PT.createHand(cfg, seats);
  Gm.meta = { sit: null, sitLabel: runLabel(run), mode: run.kind, run: run.id };
  Gm.runCtx = { order, bbc, table: t.id, n };
  return Gm;
}

/* Apply a finished hand to the run: chips, busts, other tables, balancing, blinds. Returns event strings. */
function runAfterHand(run, Gm, decs) {
  const ev = [], { order, bbc } = Gm.runCtx;
  const before = order.map(pid => run.players[pid].chips);
  let tot0 = 0, tot1 = 0;
  order.forEach((pid, j) => {
    const p = run.players[pid], st = Gm.players[j].stack;
    tot0 += p.chips;
    p.chips = st <= 0 ? 0 : Math.max(1, Math.round(st * bbc / BB));
    tot1 += p.chips;
  });
  if (tot1 !== tot0) { // keep chips conserved after unit rounding
    let big = -1; order.forEach(pid => { const p = run.players[pid]; if (p.chips > 0 && (big < 0 || p.chips > run.players[big].chips)) big = pid; });
    if (big >= 0) run.players[big].chips += tot0 - tot1;
  }
  const hj = Gm.hero;
  run.hands++; run.t = Date.now();
  if (decs) { run.stats.nDec += decs.n; run.stats.loss += decs.loss; run.stats.good += decs.good; run.stats.post = (run.stats.post || 0) + (decs.post || 0); }
  if (run.kind === 'cash') {
    run.heroNet += Gm.results.net[hj] / BB;
    run.graph.push(+run.heroNet.toFixed(2));
    if (run.evGraph) run.evGraph.push(+run.stats.loss.toFixed(2));
    if (run.cfg.hands && run.hands >= run.cfg.hands) {
      const pm = run.cfg.postMin || 0, short = pm && (run.stats.post || 0) < pm && run.hands < 2 * run.cfg.hands;
      if (!short) { run.status = 'done'; ev.push('Session complete.'); }
      else if (run.hands === run.cfg.hands) ev.push(`Playing on until you make ${pm} decisions after the flop (${run.stats.post || 0} so far), for at most ${run.cfg.hands} more hands.`);
    }
    return ev;
  }
  const busted = order.map((pid, j) => ({ pid, start: before[j] })).filter(x => run.players[x.pid].chips <= 0 && !run.players[x.pid].out);
  if (run.kind === 'mtt') {
    const bb = bbOf(run), ante = anteOn(run);
    for (const t of run.tables) if (!t.seats.includes(0)) for (const x of simTable(run, t, bb, ante)) busted.push(x);
  }
  bust(run, busted, ev);
  const hero = run.players[0];
  if (run.kind === 'mtt') rebalance(run, ev);
  run.hil++;
  if (run.hil >= STRUCT[run.cfg.struct].hpl) {
    run.hil = 0;
    if (run.level < LEVELS.length - 1) { // the last level repeats; do not announce the same blinds again
      run.level++;
      const bb = bbOf(run);
      ev.push(`Blinds up: ${bb / 2}/${bb}${anteOn(run) ? ', ante ' + bb : ''}.`);
    }
  }
  run.graph.push(+(hero.chips / bbOf(run)).toFixed(1));
  if (remaining(run) === 1) {
    const w = alive(run)[0];
    w.out = 1; w.prize = run.payouts[0];
    ev.push(w.pid === 0 ? 'You won the tournament!' : `${w.name} wins the tournament.`);
  }
  if (hero.out) { run.status = 'done'; run.place = hero.out; run.prize = hero.prize || 0; }
  return ev;
}
function bust(run, list, ev) {
  if (!list.length) return;
  let R = remaining(run);
  const R0 = R;
  list.sort((a, b) => a.start - b.start);
  for (const x of list) {
    const p = run.players[x.pid];
    p.out = R; p.prize = R <= run.payouts.length ? run.payouts[R - 1] : 0;
    if (p.pid === 0) ev.push(`You finished ${ordinal(R)}${p.prize ? ' (in the money)' : ''}.`);
    else if (R <= run.payouts.length + 1 || run.kind === 'sng' || heroTable(run).seats.includes(p.pid)) ev.push(`${p.name} is out in ${ordinal(R)}.`);
    R--;
  }
  const paid = run.payouts.length;
  // two or more can bust on one hand across the bubble (4 left -> 2 with 3 paid), so test the crossing, not equality
  if (R0 > paid && R <= paid && R >= 2 && !run.bubbleBurst) { run.bubbleBurst = true; ev.push('The bubble has burst: everyone left is in the money.'); }
}
function ordinal(n) { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }

/* One quick hand at a table the hero is not sitting at. */
function simTable(run, t, bb, ante) {
  const occ = occupied(run, t);
  if (occ.length < 2) return [];
  const P = occ.map(x => run.players[x.pid]), n = P.length, start = P.map(p => p.chips);
  t.sim = ((t.sim || 0) + 1) % n;
  let pot = 0;
  const take = (p, x) => { x = Math.min(x, p.chips); p.chips -= x; pot += x; return x; };
  take(P[(t.sim + 1) % n], bb / 2); take(P[(t.sim + 2) % n], bb); if (ante) take(P[(t.sim + 2) % n], bb);
  const avgM = start.reduce((a, b) => a + b, 0) / n / bb;
  const pA = clamp(0.025 + 0.9 / Math.max(avgM, 1), 0.03, 0.35), r = PT.rnd();
  let winner;
  const pickW = ws => { let s = ws.reduce((a, b) => a + b, 0), x = PT.rnd() * s; for (let i = 0; i < ws.length; i++) { x -= ws[i]; if (x <= 0) return i; } return ws.length - 1; };
  if (r < pA) {
    const j = pickW(P.map((p, i) => start[i] > 0 ? 1 / Math.pow(Math.max(start[i] / bb, 1), 0.7) : 0));
    const c = pickW(P.map((p, i) => i === j ? 0 : start[i] / bb + 5));
    const sj = P[j].chips, sc = P[c].chips, amt = Math.min(sj, sc);
    take(P[j], amt); take(P[c], amt);
    const short = start[j] <= start[c] ? j : c, long = short === j ? c : j;
    winner = PT.rnd() < 0.45 ? short : long;
  } else if (r < pA + 0.3) {
    const a = PT.rint(n); let b = PT.rint(n - 1); if (b >= a) b++;
    const x = Math.floor(Math.min((2 + PT.rint(7)) * bb, 0.4 * P[a].chips, 0.4 * P[b].chips));
    take(P[a], x); take(P[b], x);
    winner = PT.rnd() < 0.5 ? a : b;
  } else winner = PT.rint(n);
  P[winner].chips += pot;
  return P.map((p, i) => ({ pid: p.pid, start: start[i] })).filter(x => run.players[x.pid].chips <= 0);
}
/* Break tables as the field shrinks and keep table sizes within one of each other. */
function rebalance(run, ev) {
  const size = run.cfg.size, R = remaining(run);
  const count = t => occupied(run, t).length;
  for (const t of run.tables) t.seats = t.seats.map(pid => pid != null && !run.players[pid].out ? pid : null);
  run.tables = run.tables.filter(t => count(t) > 0);
  const seatIn = (t, pid) => { const s = t.seats.indexOf(null); if (s >= 0) t.seats[s] = pid; };
  while (run.tables.length > 1 && R <= (run.tables.length - 1) * size) {
    const br = run.tables.slice().sort((a, b) => count(a) - count(b) || b.id - a.id)[0];
    const movers = occupied(run, br).map(x => x.pid);
    run.tables = run.tables.filter(t => t !== br);
    for (const pid of movers) { const to = run.tables.slice().sort((a, b) => count(a) - count(b))[0]; seatIn(to, pid); if (pid === 0) ev.push(`Your table broke. You move to table ${to.id}.`); }
    if (run.tables.length === 1) ev.push(`Final table! ${R} players left.`);
    else if (!movers.includes(0)) ev.push(`Table ${br.id} broke; ${movers.length} players moved.`);
  }
  for (let guard = 0; guard < 40 && run.tables.length > 1; guard++) {
    const s = run.tables.slice().sort((a, b) => count(a) - count(b)), lo = s[0], hi = s[s.length - 1];
    if (count(hi) - count(lo) < 2) break;
    const cand = occupied(run, hi).map(x => x.pid).filter(pid => pid !== 0);
    const pid = cand[PT.rint(cand.length)];
    hi.seats[hi.seats.indexOf(pid)] = null; seatIn(lo, pid);
    if (lo.seats.includes(0)) ev.push(`${run.players[pid].name} joins your table.`);
  }
}
function runSummary(run) {
  const s = run.stats, hero = run.players[0];
  return {
    hands: run.hands, evLoss: s.loss, perDec: s.nDec ? s.loss / s.nDec : 0, acc: s.nDec ? s.good / s.nDec : 0,
    net: run.heroNet, bb100: run.hands ? run.heroNet / run.hands * 100 : 0,
    place: run.place, prize: run.prize, field: run.cfg.field, left: remaining(run), chips: hero.chips, bb: bbOf(run)
  };
}

/* ---------- Drills from a saved hand ---------- */
function canDrill(rec, type) {
  const h = rec && rec.hand;
  if (!h || !rec.dec || !rec.dec.length) return false;
  if (type === 'newboard') {
    return h.board.length >= 3 && h.acts.some(a => a.st >= 1 && a.i === h.hero);
  }
  return true;
}
function drillHand(rec, type, k) {
  const h = rec.hand, d = rec.dec[k] || rec.dec[0], hi = d && d.hi != null ? d.hi : 0;
  let script, holes = null, board = null, heroCards = null;
  if (type === 'exact') { script = h.acts.slice(0, hi); holes = h.holes; board = h.board; }
  else if (type === 'newcards') script = h.acts.slice(0, hi);
  else { script = h.acts.filter(a => a.st === 0); heroCards = h.holes[h.hero]; }
  const cfg = Object.assign({}, h.cfg, {
    script: script.map(a => ({ st: a.st, i: a.i, kind: a.kind, to: a.to })), scriptLive: true,
    holes: holes ? holes.map(x => x && x.slice()) : null, board: board ? board.slice() : null, heroCards
  });
  const Gm = PT.createHand(cfg, h.seats.map(s => Object.assign({}, s)));
  Gm.meta = { sit: rec.sit, sitLabel: rec.label, mode: 'drill' };
  return Gm;
}
/* The full record of a hand for replays and drills. */
function handData(Gm) {
  return {
    cfg: { format: Gm.cfg.format, stage: Gm.cfg.stage || null, ante: !!Gm.cfg.ante, prizes: Gm.prizes || null, rake: Gm.cfg.rake || null },
    seats: Gm.players.map(p => ({ name: p.name, type: p.type, stack: p.start })),
    holes: Gm.players.map(p => p.hand ? p.hand.slice() : null), board: Gm.board.slice(), hero: Gm.hero,
    acts: Gm.history.filter(x => x.kind !== 'post').map(x => ({ st: x.street, i: x.i, kind: x.kind, to: x.to }))
  };
}
/* Rebuild a saved hand and apply its first `step` actions (for the replay viewer). */
function replayState(rec, step) {
  const h = rec.hand;
  const cfg = Object.assign({}, h.cfg, { script: null, holes: h.holes, board: h.board });
  const Gm = PT.createHand(cfg, h.seats.map(s => Object.assign({}, s)));
  Gm.meta = { sit: rec.sit, sitLabel: rec.label, mode: 'replay' };
  for (let k = 0; k < step && k < h.acts.length && !Gm.over; k++) { const a = h.acts[k]; PT.act(Gm, a.i, a.kind, a.to); }
  return Gm;
}

Object.assign(PT, { STRUCT, LEVELS, createRun, runSetupHand, runAfterHand, runSummary, runLabel, remaining, heroTable, bbOf, anteOn, tablePrizes, payouts, ordinal, canDrill, drillHand, handData, replayState });
})(typeof window !== 'undefined' ? window : globalThis);
