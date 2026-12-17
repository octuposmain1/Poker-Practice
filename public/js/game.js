/* Game engine: No-Limit Hold'em hand flow, betting rules, side pots, range tracking, bots, scripted spots.
   Chips are integers; 1 big blind = 100 chips. Players are stored in preflop action order. */
(function (G) {
'use strict';
const PT = G.PT, BB = 100;
const POS = {
  2: ['BTN', 'BB'], 3: ['BTN', 'SB', 'BB'], 4: ['CO', 'BTN', 'SB', 'BB'], 5: ['HJ', 'CO', 'BTN', 'SB', 'BB'],
  6: ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 7: ['UTG', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  8: ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 9: ['UTG', 'UTG+1', 'MP', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB']
};
const PRIZES = {
  final9: [0.3, 0.2, 0.14, 0.1, 0.08, 0.065, 0.05, 0.035, 0.03], final6: [0.38, 0.24, 0.15, 0.1, 0.07, 0.06],
  bubble4: [0.5, 0.3, 0.2], bubble3: [0.65, 0.35], hu: [0.65, 0.35]
};
const sbIdx = n => n === 2 ? 0 : n - 2;
const bbIdx = n => n - 1;
const btnIdx = n => n === 2 ? 0 : n - 3;
function postOrder(n) { if (n === 2) return [1, 0]; const o = [n - 2, n - 1]; for (let i = 0; i < n - 2; i++) o.push(i); return o; }
function postRank(G, i) { return G.postOrd.indexOf(i); }
function potOf(G) { let s = G.deadAnte; for (const p of G.players) s += p.total; return s; }
/* Rake (cash games): R = { pct (share of the pot), cap (chips) }, from createHand's cfg.rake ({ pct, cap in big
   blinds }). It is taken from a pot that saw a flop ("no flop, no drop"), on what was called (an uncalled bet goes back
   first). Tournaments take none. → chips, not rounded (settle rounds down to a chip) */
function rakeOf(R, pot) { return R && pot > 0 ? Math.min(R.cap, R.pct * pot) : 0; }
function rakeFor(cfg, prizes) {
  const r = cfg && cfg.rake;
  if (prizes || !r || !(r.pct > 0) || r.cap === 0) return null;
  return { pct: Math.min(1, +r.pct), cap: r.cap == null || !(r.cap >= 0) ? Infinity : r.cap * BB };
}
/* The pot as player i can win it: every contribution capped at i's own most it can put in (total + stack). Chips
   beyond that are a side pot i can't win, or the uncalled part of a bet bigger than i's stack, which goes back. */
function effPot(G, i) {
  const me = G.players[i], cap = me.total + me.stack; let s = G.deadAnte;
  for (const q of G.players) s += Math.min(q.total, cap);
  return s;
}

/* ---------- Setup ---------- */
function createHand(cfg, seats) {
  const n = seats.length;
  const G = {
    cfg, n, players: seats.map((s, i) => ({
      i, name: s.name, type: s.type, isHero: s.type === 'hero', pos: POS[n][i], stack: s.stack, start: s.stack,
      committed: 0, total: 0, hand: null, folded: false, allIn: false, acted: false, actedSeq: -1, width: 0, myBet: 0, shown: false
    })),
    postOrd: postOrder(n), street: 0, board: [], deadAnte: 0, curBet: 0, lastRaise: BB, nRaises: 0, raiseSeq: 0,
    aggressor: -1, opener: -1, preAgg: -1, lastAgg: -1, toAct: -1, history: [], over: false, hypo: false,
    script: cfg.script || null, scriptPos: 0, phase: cfg.script ? 'script' : 'live', dealt: false, results: null, decisions: []
  };
  G.hero = G.players.findIndex(p => p.isHero);
  G.fixedBoard = (cfg.board || []).slice(0, 5);
  while (G.fixedBoard.length < 5) G.fixedBoard.push(-1);
  G.trk = {
    base: G.players.map(() => new Float32Array(169).fill(1)),
    act: G.players.map(p => p.isHero || p.type === 'reg' ? null : new Float32Array(169).fill(1))
  };
  G.prizes = cfg.prizes || null; G.bfC = new Map(); G.rake = rakeFor(cfg, G.prizes);
  if (G.prizes) {
    const st = G.players.map(p => p.start);
    G.bf = G.players.map((_, i) => G.players.map((__, j) => i === j ? 1 : PT.bubbleFactor(st, G.prizes, i, j)));
  } else G.bf = null;
  // blinds and ante
  const sb = G.players[sbIdx(n)], bb = G.players[bbIdx(n)];
  post(G, sb, Math.min(sb.stack, BB / 2));
  post(G, bb, Math.min(bb.stack, BB));
  if (cfg.ante) { const a = Math.min(bb.stack, BB); bb.stack -= a; G.deadAnte += a; bb.anteAmt = a; if (bb.stack === 0) bb.allIn = true; }
  G.curBet = BB; G.lastRaise = BB;
  G.toAct = firstToAct(G, [...Array(n).keys()]);
  if (!G.script) dealHoles(G);
  return G;
}
function post(G, p, amt) { p.stack -= amt; p.committed += amt; p.total += amt; if (p.stack === 0) p.allIn = true; G.history.push({ street: 0, i: p.i, kind: 'post', added: amt, to: p.committed }); }
function firstToAct(G, order) { for (const j of order) { const q = G.players[j]; if (!q.folded && !q.allIn && (!q.acted || q.committed < G.curBet)) return j; } return -1; }

/* ---------- Dealing ---------- */
function reservedSet(G) {
  const used = new Uint8Array(52);
  for (const c of G.board) used[c] = 1;
  for (const c of G.fixedBoard) if (c >= 0) used[c] = 1;
  for (const p of G.players) if (p.hand) { used[p.hand[0]] = 1; used[p.hand[1]] = 1; }
  const hc = G.cfg.heroCards; if (hc && hc.length === 2) { used[hc[0]] = 1; used[hc[1]] = 1; }
  if (G.cfg.holes) for (const h of G.cfg.holes) if (h && h.length === 2) { used[h[0]] = 1; used[h[1]] = 1; }
  return used;
}
function sampleFromRange(w, used) {
  const big = w.length === PT.NC;
  let tot = 0; const ws = new Float64Array(PT.NC);
  for (let k = 0; k < PT.NC; k++) {
    if (used[PT.CA[k]] || used[PT.CB[k]]) continue;
    const x = big ? w[k] : w[PT.CCL[k]];
    if (x > 0) { ws[k] = x; tot += x; }
  }
  if (tot <= 0) { for (let k = 0; k < PT.NC; k++) if (!used[PT.CA[k]] && !used[PT.CB[k]]) { ws[k] = 1; tot++; } }
  let r = PT.rnd() * tot;
  for (let k = 0; k < PT.NC; k++) { if (ws[k] <= 0) continue; r -= ws[k]; if (r <= 0) return [PT.CA[k], PT.CB[k]]; }
  for (let k = PT.NC - 1; k >= 0; k--) if (ws[k] > 0) return [PT.CA[k], PT.CB[k]];
  return null;
}
function dealHoles(G) {
  if (G.dealt) return;
  const holes = G.cfg.holes;
  if (holes) G.players.forEach((p, i) => { const x = holes[i]; if (!p.hand && x && x.length === 2) p.hand = x.slice(); });
  const used = new Uint8Array(52);
  for (const c of G.board) used[c] = 1;
  for (const c of G.fixedBoard) if (c >= 0) used[c] = 1;
  for (const p of G.players) if (p.hand) { used[p.hand[0]] = 1; used[p.hand[1]] = 1; }
  const h = G.players[G.hero];
  if (h && !h.hand) {
    const fixed = G.cfg.heroCards;
    if (fixed && fixed.length === 2 && !used[fixed[0]] && !used[fixed[1]]) h.hand = fixed.slice();
    else h.hand = G.script ? sampleFromRange(G.trk.base[G.hero], used) : randomHand(used);
    used[h.hand[0]] = used[h.hand[1]] = 1;
  }
  for (const p of G.players) {
    if (p.hand) continue;
    if (!p.folded && G.script) p.hand = sampleFromRange(rangeOf(G, p.i, p.type === 'reg' ? 'base' : 'act'), used);
    else p.hand = randomHand(used);
    used[p.hand[0]] = used[p.hand[1]] = 1;
  }
  G.dealt = true;
}
function randomHand(used) {
  const a = drawCard(used); used[a] = 1; const b = drawCard(used); used[a] = 0; return [a, b];
}
function drawCard(used) { let c; do { c = PT.rint(52); } while (used[c]); return c; }
function dealBoard(G, count) {
  for (let t = 0; t < count; t++) {
    const slot = G.board.length;
    let c = G.fixedBoard[slot];
    if (c < 0 || G.board.includes(c)) { const used = reservedSet(G); c = drawCard(used); }
    G.board.push(c);
  }
}

/* ---------- Rules ---------- */
function legal(G, i) {
  const p = G.players[i], toCall = Math.max(0, G.curBet - p.committed), callAmt = Math.min(toCall, p.stack);
  let others = 0; for (const q of G.players) if (q !== p && !q.folded && !q.allIn) others++;
  const canRaise = others > 0 && p.stack > toCall && p.actedSeq < G.raiseSeq + (p.acted ? 0 : 1);
  const maxTo = p.committed + p.stack, minTo = Math.min(G.curBet + G.lastRaise, maxTo);
  return { toCall, callAmt, canCheck: toCall === 0, canRaise, minTo, maxTo };
}
function act(G, i, kind, to) {
  const p = G.players[i], L = legal(G, i);
  if (kind === 'check' && L.toCall > 0) kind = 'call';
  if (kind === 'call' && L.toCall === 0) kind = 'check';
  if (kind === 'raise' && !L.canRaise) kind = L.toCall > 0 ? 'call' : 'check';
  if (kind === 'raise') to = Math.max(L.minTo, Math.min(L.maxTo, Math.round(to)));
  if (!G.hypo) track(G, i, kind, to);
  let added = 0;
  if (kind === 'call') added = L.callAmt;
  else if (kind === 'raise') {
    added = to - p.committed;
    const inc = to - G.curBet;
    if (inc >= G.lastRaise) { G.lastRaise = inc; G.raiseSeq++; }
    G.curBet = to; G.nRaises++; G.aggressor = i;
    if (G.street === 0) { G.preAgg = i; if (G.opener < 0) G.opener = i; }
    p.myBet = to;
  } else if (kind === 'fold') p.folded = true;
  p.stack -= added; p.committed += added; p.total += added;
  if (p.stack === 0 && kind !== 'fold') p.allIn = true;
  p.acted = true; p.actedSeq = G.raiseSeq;
  G.history.push({ street: G.street, i, kind, added, to: p.committed, allIn: p.allIn && kind !== 'fold', pot: potOf(G) });
  advance(G);
}
function advance(G) {
  const live = G.players.filter(p => !p.folded);
  if (live.length === 1) { if (G.hypo) { G.roundOver = true; G.handOver = true; return; } settle(G, false); return; }
  if (G.players.every(p => p.folded || p.allIn || (p.acted && p.committed === G.curBet))) {
    if (G.hypo) { G.roundOver = true; return; }
    nextStreet(G); return;
  }
  const ord = G.street === 0 ? [...Array(G.n).keys()] : G.postOrd;
  const idx = ord.indexOf(G.toAct);
  for (let k = 1; k <= G.n; k++) {
    const j = ord[(idx + k) % G.n], q = G.players[j];
    if (!q.folded && !q.allIn && (!q.acted || q.committed < G.curBet)) { G.toAct = j; return; }
  }
  if (G.hypo) { G.roundOver = true; return; }
  nextStreet(G);
}
function nextStreet(G) {
  G.lastAgg = G.aggressor >= 0 ? G.aggressor : (G.street === 0 ? G.preAgg : -1);
  for (const p of G.players) { p.committed = 0; p.acted = false; p.actedSeq = -1; }
  G.curBet = 0; G.lastRaise = BB; G.nRaises = 0; G.raiseSeq = 0; G.aggressor = -1;
  if (G.street === 3) { settle(G, true); return; }
  G.street++;
  dealBoard(G, G.street === 1 ? 3 : 1);
  updateTrackersForBoard(G);
  const canAct = G.players.filter(p => !p.folded && !p.allIn);
  const live = G.players.filter(p => !p.folded);
  // heads-up with chips behind on both sides: keep the ranges and stacks as the street starts, for the street solver
  // (flop, turn) and the river solver (G.riverStart is the same snapshot on the river)
  G.riverStart = null; G.streetStart = null;
  if (live.length === 2 && canAct.length === 2) {
    const [oop, ip] = live.map(p => p.i).sort((a, b) => postRank(G, a) - postRank(G, b));
    G.streetStart = {
      street: G.street, oop, ip, stacks: G.players.map(p => p.stack), pot: potOf(G),
      base: [G.trk.base[oop].slice(), G.trk.base[ip].slice()],
      act: [G.trk.act[oop] ? G.trk.act[oop].slice() : null, G.trk.act[ip] ? G.trk.act[ip].slice() : null]
    };
    if (G.street === 3) G.riverStart = G.streetStart;
  }
  // a heads-up solve of the street that just ended gives the new street's balanced ranges (applyHandoff): the best
  // one offered whose lines include the one the hand took
  if (G.handoffs) { for (const H of G.handoffs) if (applyHandoff(G, H)) break; G.handoffs = null; }
  if (canAct.length <= 1 && live.length > 1) {
    // everyone all-in (or one player left with chips): run it out
    if (!G.dealt) dealHoles(G);
    G.runout = true;
    while (G.street < 3) { G.street++; dealBoard(G, 1); }
    settle(G, true); return;
  }
  G.toAct = firstToAct(G, G.postOrd);
}

/* ---------- Settlement ---------- */
/* What each player wins from the hand as it stands (pure: G is not changed): the pots by contribution level, the rake,
   and the chips each player gets back. showdown: scores per live player (PT.eval2b, higher wins), or null when one
   player is left. settle pays it out; the vs. Table best response (table_br.js) reads it for made-up showdowns. */
function payout(G, scores) {
  const showdown = !!scores, ps = G.players, contrib = ps.map(p => p.total);
  const levels = [...new Set(contrib.filter(x => x > 0))].sort((a, b) => a - b);
  let prev = 0; const pots = [];
  for (const L of levels) {
    let amt = 0, nc = 0; const elig = [];
    for (let j = 0; j < ps.length; j++) {
      const x = Math.min(contrib[j], L) - Math.min(contrib[j], prev);
      amt += x; if (x > 0) nc++;
      if (!ps[j].folded && contrib[j] >= L) elig.push(j);
    }
    if (!pots.length && G.deadAnte > 0) { amt += G.deadAnte; nc++; }
    // nc: who put chips in this pot (the dead ante counts as one); a pot of one player's chips is an uncalled bet
    if (elig.length) pots.push({ amt, elig, nc }); else if (pots.length) { pots[pots.length - 1].amt += amt; pots[pots.length - 1].nc += nc; }
    prev = L;
  }
  // rake (G.rake, cash games): only once a flop is dealt, on the pots more than one player paid into, rounded down to a
  // chip; each such pot gives its share
  let rake = 0;
  if (G.rake && G.board.length >= 3) {
    const raked = pots.filter(p => p.nc > 1), base = raked.reduce((t, p) => t + p.amt, 0);
    rake = Math.floor(rakeOf(G.rake, base));
    let left = rake;
    for (const p of raked) { p.rake = Math.floor(rake * p.amt / base); left -= p.rake; }
    if (raked.length) raked[0].rake += left;
    for (const p of raked) p.amt -= p.rake;
  }
  const live = ps.filter(p => !p.folded);
  const won = ps.map(() => 0);
  for (const pot of pots) {
    let winners;
    if (!showdown || pot.elig.length === 1) winners = showdown ? pot.elig.slice() : [live[0].i].filter(i => pot.elig.includes(i));
    else { const best = Math.max(...pot.elig.map(i => scores[i])); winners = pot.elig.filter(i => scores[i] === best); }
    if (!winners.length) winners = pot.elig.slice();
    // odd chips go to the first winner left of the button (postflop order: SB first; BB before the button heads-up)
    winners.sort((a, b) => postRank(G, a) - postRank(G, b));
    const share = Math.floor(pot.amt / winners.length); let rem = pot.amt - share * winners.length;
    for (const w of winners) { won[w] += share + (rem > 0 ? 1 : 0); rem--; }
    pot.winners = winners;
  }
  return { pots, won, rake };
}
function settle(G, showdown) {
  if (!G.dealt) dealHoles(G);
  const ps = G.players, scores = {};
  if (showdown) for (const p of ps) if (!p.folded) { scores[p.i] = PT.eval2b(p.hand[0], p.hand[1], G.board); p.shown = true; }
  const { pots, won, rake } = payout(G, showdown ? scores : null);
  for (const p of ps) p.stack += won[p.i];
  G.results = { pots, won, showdown, scores, net: ps.map(p => p.stack - p.start), rake };
  G.over = true; G.toAct = -1;
}

/* ---------- Views (what a player can see) ---------- */
function rangeOf(G, i, asm) { return (asm === 'act' && G.trk.act[i]) || G.trk.base[i]; }
function typeFor(G, i, asm) { const p = G.players[i]; return p.isHero || asm !== 'act' ? PT.TYPES.reg : PT.TYPES[p.type] || PT.TYPES.reg; }
function effStack(G, i) {
  const p = G.players[i]; let mx = 0;
  for (const q of G.players) if (q !== p && !q.folded) mx = Math.max(mx, q.stack + q.committed);
  return Math.min(p.stack + p.committed, mx) / BB;
}
function preView(G, i) {
  const p = G.players[i], n = G.n, L = legal(G, i), agg = G.aggressor;
  let nb = 0; for (let j = i + 1; j < n; j++) if (!G.players[j].folded) nb++;
  let nLimpers = 0, nCallers = 0;
  for (const q of G.players) {
    if (q === p || q.folded || !q.acted) continue;
    if (G.nRaises === 0) { if (q.committed === G.curBet && q.i !== bbIdx(n)) nLimpers++; }
    else if (q.i !== agg && q.committed === G.curBet) nCallers++;
  }
  let ip;
  if (agg >= 0) ip = postRank(G, i) > postRank(G, agg);
  else { ip = true; for (const q of G.players) if (q !== p && !q.folded && postRank(G, q.i) > postRank(G, i)) ip = false; }
  return {
    n, i, pos: p.pos, nb, isSB: n > 2 && i === sbIdx(n), isBB: i === bbIdx(n), nRaises: G.nRaises, toCall: L.callAmt, curBet: G.curBet,
    committed: p.committed, stack: p.stack, minTo: L.minTo, pot: effPot(G, i), nLimpers, nCallers, eff: effStack(G, i), ip,
    aggWidth: agg >= 0 ? G.players[agg].width : 0, aggW: agg >= 0 ? G.trk.base[agg] : null, openerIsMe: G.opener === i,
    aggCommitted: agg >= 0 ? G.players[agg].committed : 0, aggMax: agg >= 0 ? G.players[agg].committed + G.players[agg].stack : 0,
    myWidth: p.width, myBet: p.myBet, facingAllIn: agg >= 0 && G.players[agg].allIn && L.toCall > 0, ante: !!G.cfg.ante,
    format: G.cfg.format, bf: preBF(G, i, L), acted: p.acted,
    // limped voluntarily and now faces an iso-raise (the BB's free check and the SB's posted blind don't count)
    limped: G.nRaises === 1 && p.acted && p.committed >= BB && p.committed < G.curBet && i !== bbIdx(n) && G.opener !== i,
    // flatted an open and now faces a squeeze
    calledOpen: G.nRaises === 2 && p.acted && p.committed >= BB && p.committed < G.curBet && G.opener !== i
  };
}
function postView(G, i) {
  const p = G.players[i], L = legal(G, i), live = G.players.filter(q => !q.folded);
  let ip = true; for (const q of live) if (q !== p && postRank(G, q.i) > postRank(G, i)) ip = false;
  const bi = PT.boardInfo(G.board);
  return {
    street: G.street, pot: effPot(G, i), toCall: L.callAmt, curBet: G.curBet, committed: p.committed, stack: p.stack, minTo: L.minTo,
    nRaisesStreet: G.nRaises, initiative: G.lastAgg === i, ip, nOpp: live.length - 1, canRaise: L.canRaise, wet: bi.wet,
    bf: G.prizes && L.callAmt > 0 && G.aggressor >= 0 && G.aggressor !== i ? bfAt(G, i, G.aggressor, L.callAmt, effPot(G, i)) : 1,
    checkToAgg: G.curBet === 0 && G.lastAgg >= 0 && G.lastAgg !== i && !G.players[G.lastAgg].folded && !G.players[G.lastAgg].allIn && postRank(G, G.lastAgg) > postRank(G, i)
  };
}
/* Bubble factor of i against j for a wager, from the current stacks (cached per hand state). The fold state gives the
   pot as it stands to j. Calling and losing costs i `lose` chips more (to j); winning gains i `win` chips (from j):
     BF = (ICM loss per chip lost) / (ICM gain per chip won), clamped to [1, 3].
   Heads-up ICM is linear in chips, so BF is exactly 1 there (rounded to 1e-9 first so float noise doesn't leak). */
function bfAt(G, i, j, lose, win) {
  if (!G.prizes || i === j || j < 0 || i < 0) return 1;
  const potNow = potOf(G);
  if (win === undefined) win = potNow + lose;
  const L = Math.max(1, Math.round(lose / 10) * 10), W = Math.max(1, Math.round(win / 10) * 10);
  const key = i + ':' + j + ':' + L + ':' + W + ':' + G.street + ':' + Math.round(potNow / 10);
  const C = G.bfC || (G.bfC = new Map());
  let x = C.get(key);
  if (x === undefined) {
    const st = G.players.map(p => p.stack);
    st[j] += potNow;
    const l = Math.min(L, st[i]), w = Math.min(W, st[j]);
    if (l <= 0 || w <= 0) x = 1;
    else {
      const sF = st, sW = st.slice(), sL = st.slice();
      sW[i] += w; sW[j] -= w; sL[i] -= l; sL[j] += l;
      const eF = PT.icm(sF, G.prizes)[i], gain = PT.icm(sW, G.prizes)[i] - eF, loss = eF - PT.icm(sL, G.prizes)[i];
      x = gain <= 1e-12 ? 3 : Math.round(((loss / l) / (gain / w)) * 1e9) / 1e9;
      x = Math.max(1, Math.min(3, x));
    }
    C.set(key, x);
  }
  return x;
}
/* Prize equity player i gains per chip by winning `win` chips from j, from the same starting point as bfAt (the stacks
   behind, with the pot at j): the scale bfAt's BF is relative to, for comparing wins of different sizes. 1 without prizes. */
function icmGainRate(G, i, j, win) {
  if (!G.prizes || i === j || j < 0 || i < 0) return 1;
  const potNow = potOf(G), W = Math.max(1, Math.round(win / 10) * 10), key = 'g:' + i + ':' + j + ':' + W + ':' + G.street + ':' + Math.round(potNow / 10);
  const C = G.bfC || (G.bfC = new Map());
  let x = C.get(key);
  if (x === undefined) {
    const st = G.players.map(p => p.stack); st[j] += potNow;
    const w = Math.min(W, st[j]);
    if (w <= 0) x = 0;
    else { const sW = st.slice(); sW[i] += w; sW[j] -= w; x = (PT.icm(sW, G.prizes)[i] - PT.icm(st, G.prizes)[i]) / w; }
    C.set(key, x);
  }
  return x;
}
/* Preflop bubble factor for a bot's view: against the player whose raise it faces (for the call, with the pot it can
   win); for an open, the largest against anyone still to act, for the stack it could get in. */
function preBF(G, i, L) {
  if (!G.prizes) return 1;
  const p = G.players[i], agg = G.aggressor;
  if (agg >= 0 && agg !== i) return bfAt(G, i, agg, Math.min(L.toCall, p.stack), effPot(G, i));
  let m = 1;
  for (const q of G.players) {
    if (q === p || q.folded) continue;
    const risk = Math.min(p.stack + p.committed, q.stack + q.committed) - p.committed;
    if (risk > 0) m = Math.max(m, bfAt(G, i, q.i, risk, potOf(G) + risk));
  }
  return m;
}
function policyFor(G, i, asm, w, sz) {
  const T = typeFor(G, i, asm);
  if (G.street === 0) {
    // heads-up push/fold at 15bb or less (pushfold_cfr.js): the solved game, for bots, range reads and the lookahead alike;
    // then the preflop table (preflop_data.js) where it holds a solved or imported chart for the spot; then the heuristic
    // policy. The push/fold fade (15-25bb) blends into whichever of the last two applies.
    const v = preView(G, i); if (v.limped || v.calledOpen) v.myW = w || rangeOf(G, i, asm);
    const pre = () => PT.prePolicy(v, T);
    let bp = null;
    const base = () => bp || (bp = (PT.preflopPolicy && PT.preflopPolicy(G, i, asm, pre)) || pre());
    return (PT.pushFoldPolicy && PT.pushFoldPolicy(G, i, asm, base)) || base();
  }
  let oi = G.aggressor >= 0 && G.aggressor !== i ? G.aggressor : -1;
  if (oi < 0 && G.street >= 2 && G.curBet === G.players[i].committed) { // checked to (or first in) heads-up: bet against the opponent's range
    const live = G.players.filter(q => q.i !== i && !q.folded); if (live.length === 1) oi = live[0].i;
  }
  const opp = oi >= 0 ? rangeOf(G, oi, asm) : null;
  return PT.postPolicy(postView(G, i), T, PT.boardInfo(G.board), w || rangeOf(G, i, asm), opp, sz);
}

/* ---------- Range tracking ---------- */
function normalize(w) { let m = 0; for (let k = 0; k < w.length; k++) if (w[k] > m) m = w[k]; if (m > 0 && m < 0.5) for (let k = 0; k < w.length; k++) w[k] /= m; }
/* Perceived width of a preflop shove (or near-shove) at a given depth */
function jamWidth(eff, nb, ante, facing) {
  const n1 = Math.max(1, nb);
  if (eff <= 25) return Math.max(0.02, PT.pushWidth(eff, n1, ante) * (facing ? 0.6 : 1));
  // a deep re-jam over a raise keeps the older, wider read
  if (facing) return Math.max(0.02, 0.6 * Math.max(0.06 / (1 + 0.3 * (n1 - 1)), PT.pushWidth(25, n1, ante) * Math.pow(25 / eff, 1.3)));
  // a deep open-jam: value width shrinks quickly with depth (about 1% UTG, 2% BTN at 100bb)
  return Math.max(PT.PF.jamFloor, PT.pushWidth(25, n1, ante) * Math.pow(25 / eff, PT.PF.jamExp));
}
/* Air in the perceived range of a deep hero jam: a share of the jam range that is larger when fewer players are left
   to respond, so each one calls often enough that a pure bluff doesn't print. Returns the per-class weight to add.
   `facing`: the jam is over a raise. `wOpen`: for a 3-bet jam, the width of the single raise it answers. */
function jamAir(w, jw, nOpp, facing, wOpen) { // jw: value width, or a per-class value weight array
  const F = PT.PF;
  let s = facing ? F.airShareF : F.airShare;
  if (facing && wOpen > 0) s = Math.min(F.air3Max, F.airShareF * Math.pow(wOpen / F.air3Ref, F.air3Exp));
  const a = s * Math.pow(Math.max(1, nOpp), -F.airExp);
  let val = 0, tot = 0;
  for (let c = 0; c < 169; c++) { const x = w[c] * PT.classSize(c); tot += x; val += x * (typeof jw === 'number' ? PT.softPct(c, jw) : jw[c]); }
  return tot > 0 ? Math.max(2e-4, val * a / ((1 - a) * tot)) : 2e-4;
}
/* The per-class weight that makes air share s of a jam range with value weights val */
function airTau(w, val, s) {
  let v = 0, tot = 0;
  for (let c = 0; c < 169; c++) { const x = w[c] * PT.classSize(c); tot += x; v += x * val[c]; }
  return tot > 0 ? Math.max(2e-4, v * s / ((1 - s) * tot)) : 2e-4;
}
/* The air a hero jam over a raise needs, at most tauMax: the least that still makes the players left call often enough
   that a pure bluff (PF.airEq equity when called) gains nothing. Their answers come from their own policies against
   each candidate read, so a deep jam (a lot risked to win the same pot) or a narrow opener needs less air than the
   fixed share gives, and the value hands' jams are not paid off by calls the bluffs never forced. */
function enoughAir(G, i, w, val, asm, to, tauMax) {
  const p = G.players[i], pot0 = potOf(G);
  let cover = 0; for (const q of G.players) if (q !== p && !q.folded) cover = Math.max(cover, q.committed + q.stack);
  const risk = Math.min(to, cover) - p.committed;
  if (risk <= 0) return tauMax;
  const c = Object.assign({}, G, { players: G.players.map(q => Object.assign({}, q)), history: G.history.slice(), board: G.board.slice(),
    trk: { base: G.trk.base.slice(), act: G.trk.act.slice() }, hypo: true, roundOver: false, handOver: false });
  act(c, i, 'raise', to);
  const resp = c.players.filter(q => q.i !== i && !q.folded && !q.allIn && q.committed < c.curBet);
  if (!resp.length) return tauMax;
  const eqB = PT.PF.airEq, potF = pot0 + 2 * risk, fStar = (risk - eqB * potF) / (pot0 + risk - eqB * potF);
  const rd = new Float32Array(169);
  const foldAll = tau => {
    for (let x = 0; x < 169; x++) rd[x] = w[x] * (val[x] + tau);
    normalize(rd); c.trk.base[i] = rd;
    let F = 1;
    for (const q of resp) {
      const pol = policyFor(c, q.i, asm), wq = c.trk[asm][q.i];
      let f = 0, t = 0; for (let x = 0; x < 169; x++) { const m = wq[x] * PT.classSize(x); t += m; f += m * pol.p[x * 3]; }
      F *= t > 0 ? f / t : 1;
    }
    return F;
  };
  const lo0 = 2e-4;
  if (foldAll(lo0) <= fStar) return lo0;
  if (foldAll(tauMax) > fStar) return tauMax;
  let lo = Math.log(lo0), hi = Math.log(tauMax);
  for (let k = 0; k < 10; k++) { const m = (lo + hi) / 2; if (foldAll(Math.exp(m)) > fStar) lo = m; else hi = m; }
  return Math.exp(hi);
}
/* hint: player i's policy under asm from this state and range w (policyFor without a size), when the caller has it
   already (table_br.js): used for a check or call, and for a raise to the size it bets. */
function trackOne(G, i, kind, w, asm, to, hint) {
  if (!w || kind === 'fold') return;
  const col = kind === 'raise' ? 2 : 1;
  /* Postflop the size is read as the part the opponents can call: a 100bb shove into a 15bb stack reads like a 15bb bet. */
  let sz = kind === 'raise' ? to : 0;
  if (sz && w.length !== 169) { let mx = 0; for (const q of G.players) if (q.i !== i && !q.folded) mx = Math.max(mx, q.committed + q.stack); sz = Math.min(sz, Math.max(mx, G.curBet)); }
  const pol = hint && (!sz || sz === hint.raiseTo) ? hint : policyFor(G, i, asm, w, sz);
  if (w.length === 169) {
    /* Near-jam against the stack that can actually be won: 20bb from 60bb into a 20bb big blind is an all-in. */
    const p = G.players[i]; let mxOpp = 0;
    for (const q of G.players) if (q !== p && !q.folded) mxOpp = Math.max(mxOpp, q.committed + q.stack);
    const effTo = Math.min(p.committed + p.stack, mxOpp);
    /* A shove, or a raise that commits the stack that can be won (42% or more of it, where the bots' own raise sizing
       turns into a shove), is read as the jam range: the bot's own raise column when its raise is itself a shove,
       otherwise the perceived jam width. */
    // push/fold policies carry their own shove column (jam); their other raises read as the rest of the raise column
    const jamLike = kind === 'raise' && to - p.committed >= 0.42 * (effTo - p.committed), nearJam = jamLike && !pol.jam && pol.raiseTo < 0.5 * effTo;
    if (jamLike) {
      const v = preView(G, i), val = new Float32Array(169);
      if (nearJam) { const jw = jamWidth(v.eff, v.nb, v.ante, G.nRaises > 0); for (let c = 0; c < 169; c++) val[c] = PT.softPct(c, jw); }
      else if (pol.jam) { let m = 0; for (let c = 0; c < 169; c++) m = Math.max(m, pol.jam[c]); for (let c = 0; c < 169; c++) val[c] = m > 0 ? pol.jam[c] / m : 0; }
      else for (let c = 0; c < 169; c++) val[c] = pol.p[c * 3 + col];
      let tau = 2e-4;
      if (p.isHero && v.eff > 13) { // outside the push/fold zone opponents don't fully trust a hero shove
        let nOpp = 0; for (const q of G.players) if (q !== p && !q.folded && !q.allIn) nOpp++;
        // a shove over a raise reads as more value-heavy; a 3-bet shove less so against a wide opener
        tau = jamAir(w, val, nOpp, G.nRaises > 0, G.nRaises === 1 && G.aggressor >= 0 ? G.players[G.aggressor].width : 0);
        if (G.nRaises > 0) tau = enoughAir(G, i, w, val, asm, to, tau);
        /* A deep open- or iso-jam: the fixed air share shrinks with the players left, and against six of them a range
           of mostly premiums made each fold nearly everything, so 0.991^6 = 95% fold-all let any bluff print (T5s
           jamming 107bb over three limps graded best). As over a raise, the read carries the air it takes for the players
           left to stop a pure bluff, here up to PF.airOpenMax of the jam range. Only deep (over 25bb, where the read
           is no longer the push/fold widths) and in chip EV (ICM spots keep their calibrated reads). */
        else if (v.eff > 25 && !G.prizes) tau = enoughAir(G, i, w, val, asm, to, airTau(w, val, PT.PF.airOpenMax));
      }
      for (let c = 0; c < 169; c++) w[c] *= val[c] + tau;
    } else if (pol.reg && col === 2) for (let c = 0; c < 169; c++) w[c] *= pol.reg[c] + 2e-4; // a push/fold policy: a raise that isn't a shove
    else for (let c = 0; c < 169; c++) w[c] *= pol.p[c * 3 + col] + 2e-4;
  } else {
    /* Postflop, every hand keeps a little weight in case the read is wrong. That noise is a fixed share of the action's
       own mass (capped at the old flat 0.03), so a rare action such as a river raise still reads as mostly what plays it. */
    const live = PT.boardInfo(G.board).live; let s = 0, t = 0;
    for (const k of live) { if (!w[k]) continue; t += w[k]; s += w[k] * pol.p[k * 3 + col]; }
    const tau = t > 0 ? Math.max(0.002, Math.min(0.03, PT.PF.trackNoise * s / t)) : 0.03;
    for (const k of live) w[k] *= pol.p[k * 3 + col] + tau;
  }
  normalize(w);
}
function track(G, i, kind, to) {
  trackOne(G, i, kind, G.trk.base[i], 'base', to);
  trackOne(G, i, kind, G.trk.act[i], 'act', to);
  if (G.street === 0 && kind === 'raise') G.players[i].width = PT.rangeWidth(G.trk.base[i]);
}
function updateTrackersForBoard(G) {
  const dead = new Uint8Array(52); for (const c of G.board) dead[c] = 1;
  for (const key of ['base', 'act']) {
    const arr = G.trk[key];
    for (let i = 0; i < arr.length; i++) {
      let w = arr[i]; if (!w) continue;
      if (w.length === 169) { const x = new Float32Array(PT.NC); for (let k = 0; k < PT.NC; k++) x[k] = w[PT.CCL[k]]; w = arr[i] = x; }
      for (let k = 0; k < PT.NC; k++) if (dead[PT.CA[k]] || dead[PT.CB[k]]) w[k] = 0;
      normalize(w);
    }
  }
}

/* ---------- Range handoff from a heads-up solve ---------- */
/* The trackers narrow the balanced ranges action by action with the bots' heuristic policy. Where a heads-up turn
   decision of the hero's got the exact turn solve, the solve knows how an equilibrium plays the rest of the street,
   so the river starts from its reach along the line the hand took instead (docs/accuracy, section 8: the river
   grade's EVs then drift a median 6% of the pot from the reference's instead of 22%). Street CFR's lines are not
   handed on: they drifted 44%. H: an evaluation's E.handoff (evaluate.js handoffOf): { street, from, seats
   [oop, ip], at, key, board, hero, eff, lines: [{ path, m, r }] }.
   - offerHandoff(G, H): on the solve's street, keep it in G.handoffs for the street's end, best first: a later
     decision's, then by HANDOFF_RANK of its solve at the same decision; the first whose lines include the one the
     hand took is used. Once the next street has begun (the exact turn solve came back late), apply it there if
     it is better than the one in use.
   - applyHandoff(G, H): at the start of the next street, if the street's actions from the decision on are one of its
     lines (bet sizes within 1%), both balanced ranges become that line's reach, dead cards out, with HANDOFF_MIX of
     the trackers' own range mixed in (every hand keeps a little weight, as the trackers do). The street-start snapshot
     (the river's too) takes them, and the trackers too while no one has acted yet. The 'act' ranges (the opponents'
     real styles) stay the trackers'. */
const HANDOFF_MIX = 0.01, HANDOFF_RANK = { 'Street CFR': 1, 'Exact turn': 2 };
const handoffKey = hist => hist.map(x => `${x.street}.${x.i}.${x.kind}.${x.to}`).join(',');
function handoffFits(G, H) {
  if (!H || G.history.length < H.at || handoffKey(G.history.slice(0, H.at)) !== H.key) return false;
  for (let j = 0; j < H.board.length; j++) if (G.board[j] !== H.board[j]) return false;
  const p = G.players[H.hero.i];
  return !!(p && p.hand && p.hand[0] === H.hero.cards[0] && p.hand[1] === H.hero.cards[1]);
}
function handoffLine(G, H) {
  const acts = G.history.slice(H.at).filter(x => x.street === H.street && x.kind !== 'post');
  return H.lines.find(L => L.path.length === acts.length && L.path.every((a, j) => {
    const x = acts[j];
    return a.i === x.i && a.kind === x.kind && (a.kind !== 'raise' || Math.abs(a.to - Math.min(x.to, H.eff)) <= Math.max(1, 0.01 * a.to));
  })) || null;
}
function applyHandoff(G, H) {
  const S = G.streetStart;
  if (!H || !S || G.street !== H.street + 1 || S.oop !== H.seats[0] || S.ip !== H.seats[1] || !handoffFits(G, H)) return false;
  const was = S.handoff;
  if (was && (was.at > H.at || (was.at === H.at && (HANDOFF_RANK[was.from] || 0) >= (HANDOFF_RANK[H.from] || 0)))) return false;
  const L = handoffLine(G, H);
  if (!L) return false;
  const dead = new Uint8Array(52); for (const c of G.board) dead[c] = 1;
  const tracked = S.tracked || [S.base[0], S.base[1]], out = [];
  for (let q = 0; q < 2; q++) {
    const r = L.r[q], t = tracked[q];
    let sr = 0, st = 0;
    for (let k = 0; k < PT.NC; k++) if (!dead[PT.CA[k]] && !dead[PT.CB[k]]) { sr += r[k]; st += t[k]; }
    if (!(sr > 0)) return false;
    const w = new Float32Array(PT.NC); let mx = 0;
    for (let k = 0; k < PT.NC; k++) {
      if (dead[PT.CA[k]] || dead[PT.CB[k]]) continue;
      w[k] = (1 - HANDOFF_MIX) * r[k] / sr + (st > 0 ? HANDOFF_MIX * t[k] / st : 0);
      if (w[k] > mx) mx = w[k];
    }
    for (let k = 0; k < PT.NC; k++) w[k] /= mx;
    out.push(w);
  }
  S.tracked = tracked; S.base = out;
  S.handoff = { from: H.from, at: H.at, street: H.street, line: L.path.map(a => a.kind + (a.kind === 'raise' ? ' ' + a.to : '')).join(', '), m: L.m.slice() };
  if (!G.history.some(x => x.street === G.street && x.kind !== 'post')) { G.trk.base[S.oop] = out[0].slice(); G.trk.base[S.ip] = out[1].slice(); }
  return true;
}
function offerHandoff(G, H) {
  if (!H || !handoffFits(G, H)) return false;
  if (G.street !== H.street) return applyHandoff(G, H);
  const L = (G.handoffs || []).filter(x => x.street === H.street && x !== H);
  L.push(H);
  L.sort((x, y) => y.at - x.at || (HANDOFF_RANK[y.from] || 0) - (HANDOFF_RANK[x.from] || 0));
  G.handoffs = L.slice(0, 4);
  return G.handoffs.includes(H);
}

/* ---------- Bots & scripts ---------- */
function botDecide(G, i) {
  const p = G.players[i], asm = p.type === 'reg' ? 'base' : 'act', L = legal(G, i);
  const pol = policyFor(G, i, asm);
  const idx = G.street === 0 ? PT.classOf(p.hand[0], p.hand[1]) : PT.CIDX[p.hand[0] * 52 + p.hand[1]];
  const f = pol.p[idx * 3], c = pol.p[idx * 3 + 1], r = pol.p[idx * 3 + 2], tot = f + c + r || 1;
  const x = PT.rnd() * tot;
  let kind = x < r ? 'raise' : x < r + c ? 'call' : 'fold';
  // push/fold policies split the raise share into shoves (jam[], to jamTo) and the regular raise: same random draw
  const jamIt = kind === 'raise' && pol.jam && x < pol.jam[idx];
  if (kind === 'fold' && L.toCall === 0) kind = 'check';
  if (kind === 'call' && L.toCall === 0) kind = 'check';
  if (kind === 'raise' && !L.canRaise) kind = L.toCall > 0 ? 'call' : 'check';
  return { kind, to: kind === 'raise' ? (jamIt ? pol.jamTo : pol.raiseTo || L.minTo) : 0 };
}
/* During the script phase: forced actions; unscripted actors fold preflop / check postflop. Returns null when hero should decide live. */
function scriptedAction(G, i) {
  if (G.phase !== 'script') return null;
  const s = G.script[G.scriptPos];
  if (s && s.st === G.street && s.i === i) {
    G.scriptPos++;
    let to = 0;
    if (s.kind === 'raise' || s.kind === 'bet') { to = s.to || policyFor(G, i, G.players[i].type === 'reg' || G.players[i].isHero ? 'base' : 'act').raiseTo || legal(G, i).minTo; }
    if (s.kind === 'jam') { to = G.players[i].committed + G.players[i].stack; }
    return { kind: s.kind === 'bet' || s.kind === 'jam' ? 'raise' : s.kind, to, scripted: true };
  }
  if (!s && (G.players[i].isHero || G.cfg.scriptLive)) { G.phase = 'live'; dealHoles(G); return null; }
  const L = legal(G, i);
  if (G.players[i].isHero && !s) return null;
  return { kind: G.street === 0 ? (L.toCall === 0 ? 'check' : 'fold') : (L.toCall === 0 ? 'check' : 'fold'), scripted: true };
}

/* ---------- Situations ---------- */
const SIT = [
  { id: 'rfi', label: 'Open: folded to you', group: 'Preflop', street: 0 },
  { id: 'vsOpen', label: 'Facing an open raise', group: 'Preflop', street: 0 },
  { id: 'bbDefend', label: 'Big blind vs a steal', group: 'Preflop', street: 0 },
  { id: 'bvb', label: 'Blind vs blind (SB first in)', group: 'Preflop', street: 0 },
  { id: 'squeeze', label: 'Squeeze: open + caller', group: 'Preflop', street: 0 },
  { id: 'vs3bet', label: 'Facing a 3-bet', group: 'Preflop', street: 0 },
  { id: 'vs4bet', label: 'Facing a 4-bet', group: 'Preflop', street: 0 },
  { id: 'pushfold', label: 'Short stack: push or fold', group: 'Preflop', street: 0, short: true },
  { id: 'vsJam', label: 'Facing an all-in', group: 'Preflop', street: 0 },
  { id: 'cbetIP', label: 'Flop c-bet in position', group: 'Flop', street: 1 },
  { id: 'cbetOOP', label: 'Flop c-bet out of position', group: 'Flop', street: 1 },
  { id: 'vsCbet', label: 'Facing a flop c-bet', group: 'Flop', street: 1 },
  { id: 'vsCheckRaise', label: 'Facing a check-raise', group: 'Flop', street: 1 },
  { id: 'threeBetPot', label: '3-bet pot flop', group: 'Flop', street: 1 },
  { id: 'turnBarrel', label: 'Turn: barrel or check', group: 'Turn', street: 2 },
  { id: 'vsTurnBet', label: 'Facing a turn bet', group: 'Turn', street: 2 },
  { id: 'riverValue', label: 'River: value bet or bluff', group: 'River', street: 3 },
  { id: 'riverCatch', label: 'River: bluff-catch', group: 'River', street: 3 }
];
const SIT_WEIGHT = { rfi: 5, vsOpen: 3, bbDefend: 3, bvb: 1.5, squeeze: 1, vs3bet: 2, vs4bet: 0.8, pushfold: 2, vsJam: 1.5, cbetIP: 2.5, cbetOOP: 1.2, vsCbet: 2.5, vsCheckRaise: 1, threeBetPot: 1, turnBarrel: 1.6, vsTurnBet: 1.5, riverValue: 1.5, riverCatch: 1.5 };
/* returns list of {h, v, v2} index options for n players */
function sitOptions(id, n) {
  const B = bbIdx(n), S = n > 2 ? sbIdx(n) : -1, BTN = btnIdx(n), out = [];
  const nonBlind = [...Array(n).keys()].filter(i => i !== B && i !== S);
  switch (id) {
    case 'rfi': case 'pushfold': for (let h = 0; h < n; h++) if (h !== B) out.push({ h }); break;
    case 'vsOpen': for (let h = 1; h < n; h++) for (let v = 0; v < h; v++) if (v !== B) out.push({ h, v }); break;
    case 'bbDefend': for (let v = Math.max(0, n - 4); v < B; v++) out.push({ h: B, v }); break;
    case 'bvb': if (S >= 0) out.push({ h: S }); break;
    case 'squeeze': for (let h = 2; h < n; h++) for (let v = 0; v < h - 1; v++) for (let v2 = v + 1; v2 < h; v2++) if (v2 !== B) out.push({ h, v, v2 }); break;
    case 'vs3bet': for (let h = 0; h < n; h++) if (h !== B) for (let v = h + 1; v < n; v++) out.push({ h, v }); break;
    case 'vs4bet': for (let v = 0; v < n; v++) if (v !== B) for (let h = v + 1; h < n; h++) out.push({ h, v }); break;
    case 'vsJam': for (let h = 1; h < n; h++) for (let v = 0; v < h; v++) if (v !== B) out.push({ h, v }); break;
    case 'cbetIP': case 'turnBarrel': case 'riverValue': case 'vsCheckRaise':
      for (const h of nonBlind) out.push({ h, v: B }); if (n === 2) out.push({ h: 0, v: 1 }); if (S >= 0 && !nonBlind.length) out.push({ h: S, v: B }); break;
    case 'cbetOOP':
      for (const h of nonBlind) for (const v of nonBlind) if (v > h) out.push({ h, v });
      if (S >= 0) out.push({ h: S, v: B }); if (n === 2) out.push({ h: 1, v: 0, bbOpen: true }); break;
    case 'vsCbet': for (let h = 1; h < n; h++) for (let v = 0; v < h; v++) if (v !== B) out.push({ h, v }); break;
    case 'vsTurnBet': case 'riverCatch': for (let v = 0; v < B; v++) out.push({ h: B, v }); break;
    case 'threeBetPot': for (let h = 1; h < n; h++) for (let v = 0; v < h; v++) if (v !== B && !(n > 2 && v === S)) out.push({ h, v }); break;
  }
  return out;
}
function buildScript(id, o, n) {
  const { h, v, v2 } = o, B = bbIdx(n);
  const heroIP = (a, b) => postOrder(n).indexOf(a) > postOrder(n).indexOf(b);
  const P = (i, kind, st = 0) => ({ st, i, kind });
  switch (id) {
    case 'rfi': case 'bvb': case 'pushfold': return [];
    case 'vsOpen': case 'bbDefend': return [P(v, 'raise')];
    case 'vsJam': return [P(v, 'jam')];
    case 'squeeze': return [P(v, 'raise'), P(v2, 'call')];
    case 'vs3bet': return [P(h, 'raise'), P(v, 'raise')];
    case 'vs4bet': return [P(v, 'raise'), P(h, 'raise'), P(v, 'raise')];
    case 'cbetIP': return [P(h, 'raise'), P(v, 'call'), P(v, 'check', 1)];
    case 'cbetOOP': return o.bbOpen ? [P(v, 'call'), P(h, 'raise'), P(v, 'call')] : [P(h, 'raise'), P(v, 'call')];
    case 'vsCbet': return heroIP(h, v) ? [P(v, 'raise'), P(h, 'call'), P(v, 'bet', 1)] : [P(v, 'raise'), P(h, 'call'), P(h, 'check', 1), P(v, 'bet', 1)];
    case 'vsCheckRaise': return [P(h, 'raise'), P(v, 'call'), P(v, 'check', 1), P(h, 'bet', 1), P(v, 'raise', 1)];
    case 'threeBetPot': return heroIP(h, v) ? [P(v, 'raise'), P(h, 'raise'), P(v, 'call'), P(v, 'check', 1)] : [P(v, 'raise'), P(h, 'raise'), P(v, 'call')];
    case 'turnBarrel': return [P(h, 'raise'), P(v, 'call'), P(v, 'check', 1), P(h, 'bet', 1), P(v, 'call', 1), P(v, 'check', 2)];
    case 'vsTurnBet': return heroIP(h, v) ? [P(v, 'raise'), P(h, 'call'), P(v, 'bet', 1), P(h, 'call', 1), P(v, 'bet', 2)] : [P(v, 'raise'), P(h, 'call'), P(h, 'check', 1), P(v, 'bet', 1), P(h, 'call', 1), P(h, 'check', 2), P(v, 'bet', 2)];
    case 'riverValue': return [P(h, 'raise'), P(v, 'call'), P(v, 'check', 1), P(h, 'bet', 1), P(v, 'call', 1), P(v, 'check', 2), P(h, 'bet', 2), P(v, 'call', 2), P(v, 'check', 3)];
    case 'riverCatch': return heroIP(h, v) ? [P(v, 'raise'), P(h, 'call'), P(v, 'bet', 1), P(h, 'call', 1), P(v, 'bet', 2), P(h, 'call', 2), P(v, 'bet', 3)] : [P(v, 'raise'), P(h, 'call'), P(h, 'check', 1), P(v, 'bet', 1), P(h, 'call', 1), P(h, 'check', 2), P(v, 'bet', 2), P(h, 'call', 2), P(h, 'check', 3), P(v, 'bet', 3)];
  }
  return [];
}

Object.assign(PT, {
  POS, PRIZES, sbIdx, bbIdx, btnIdx, postOrder, potOf, rakeOf, rakeFor, offerHandoff, applyHandoff, handoffKey, HANDOFF_MIX, effPot, createHand, legal, act, dealHoles, settle, payout, rangeOf, typeFor,
  preView, postView, policyFor, bfAt, icmGainRate, botDecide, jamWidth, jamAir, scriptedAction, SIT, SIT_WEIGHT, sitOptions, buildScript, effStack, sampleFromRange, trackFn: track, trackOne, airTau, nextStreet
});
})(typeof window !== 'undefined' ? window : globalThis);
