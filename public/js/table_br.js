/* The vs. Table grade on heads-up turns and rivers: the hero's exact best response to the opponent as the game plays
   it. (It replaces an equilibrium with the opponent's style locked into it, river_cfr.js styleLock, which only
   approximated how the bots play.)
   - The opponent acts as game.js botDecide does: policyFor with its own assumption ('act' for a styled opponent,
     'base' for a regular), from its tracked range, against the hero's tracked range. After every action the
     trackers narrow every range as the game's do (game.js track): the bot reads only its own and the hero's, but
     the hero's is narrowed with the hero's balanced policy, which reads the bot's balanced range. Its hand is
     weighted by its tracked range at the decision (hands holding the hero's cards out), then by the policy's chance
     of each action it takes on the way.
   - The hero knows its own cards and takes, at each of its nodes, the option worth the most against the opponent's
     hands weighted by their reach there: a pure best response. Its options are the graded ones at the decision and
     PT.heroOptions with BR_LATER's sizes after that.
   - One depth-first pass (expectimax): the opponent's reach per hand goes down the tree, the hero's value per opponent
     hand comes back up. On the turn, each river card is dealt in turn, its subtree solved, added in and dropped, so
     one river subtree is held at a time. An all-in on the turn is run out over every river card.
   - Payoffs are what game.js payout gives (pots by level, odd chips, rake) for the hand's showdown result, in chips;
     under ICM, in prize equity turned into chips at the margin where the hero folds, as the solvers do (river_cfr.js
     toBBOne).
   - The game is played on light copies in the game's hypothetical mode (no settlement, no automatic next street), so
     an action that ends the hand is never tracked and a turn line's tracking is done once for all its river cards.
   tableBR(G, h, opts, budget): { evs: big blinds from this point (folding 0), one per option; best (index); eq: the
   hero's equity against the opponent's range now; pp: each option's prize equity under ICM, else null; nodes; ms }, or
   { fail: why } when the spot is not a heads-up turn or river, or the budget ran out first.
   budget: { maxMs, maxNodes, minShare, passive }. minShare: an opponent action taken by less than this share of its
   hands at the decision (over the river cards, on a turn's rivers) is played as a check or call instead of getting its
   own branch; 0 plays everything out. passive (for tests): after the decision the hero only checks or calls, so the
   values can be checked against a simulation of the game. */
(function (root) {
'use strict';
const PT = root.PT;
const BB = 100;
// 1e-4 halves a deep turn's time; on 10 turns it moved no option by more than 0.05bb
const BR_BUDGET = { maxMs: 30000, maxNodes: 3e6, minShare: 1e-4 };
// the hero's sizes after the decision: the exact turn solve's rich tree (bets of 33%, 75% and 150%, 2.5x raises; the
// all-in is always added)
const BR_LATER = { bets: [0.33, 0.75, 1.5], raises: [2.5] };

// a copy to play on: what an action or a new street changes is copied; the ranges are shared until tracked
const lite = G => Object.assign({}, G, { players: G.players.map(q => Object.assign({}, q)), history: G.history.slice(), board: G.board.slice(),
  fixedBoard: G.fixedBoard.slice(), trk: { base: G.trk.base.slice(), act: G.trk.act.slice() }, hypo: true, roundOver: false, handOver: false });

function tableBR(G, h, opts, budget) {
  const t0 = Date.now(), b = Object.assign({}, BR_BUDGET, budget || {});
  if (G.over || (G.street !== 2 && G.street !== 3) || G.toAct !== h) return { fail: 'not a turn or river decision' };
  const vs = G.players.filter(q => q.i !== h && !q.folded);
  if (vs.length !== 1) return { fail: 'not heads-up' };
  const v = vs[0].i, asm = G.players[v].type === 'reg' ? 'base' : 'act', hand = G.players[h].hand, NC = PT.NC;
  const dead = new Uint8Array(52); for (const c of G.board) dead[c] = 1; dead[hand[0]] = dead[hand[1]] = 1;
  const K = []; for (let k = 0; k < NC; k++) if (!dead[PT.CA[k]] && !dead[PT.CB[k]]) K.push(k);
  const RC = []; if (G.street === 2) for (let c = 0; c < 52; c++) if (!dead[c]) RC.push(c);
  const w0 = PT.rangeOf(G, v, asm), reach0 = new Float64Array(NC); let tot = 0;
  for (const k of K) { reach0[k] = w0[k] > 0 ? w0[k] : 0; tot += reach0[k]; }
  if (!(tot > 0)) return { fail: 'no opponent range' };

  // the hero's utility of the final stacks: chips, or prize equity under ICM
  const ICMC = new Map();
  const util = st => {
    if (!G.prizes) return st[h];
    const key = st.join(','); let e = ICMC.get(key);
    if (e === undefined) { e = PT.icm(st, G.prizes)[h]; ICMC.set(key, e); }
    return e;
  };
  const fin = (Gt, scores) => { const won = PT.payout(Gt, scores).won; return util(Gt.players.map((p, j) => p.stack + won[j])); };
  // the hand's scores on a full board (the hero's and every hand's), kept per board
  const SC = new Map();
  const scoresOn = board => {
    const key = board.join(','); let x = SC.get(key);
    if (!x) { x = { hs: PT.eval2b(hand[0], hand[1], board), sc: PT.boardInfo(board).score }; SC.set(key, x); }
    return x;
  };

  let nodes = 0, out = false;
  const tick = () => { nodes++; if (nodes > b.maxNodes || ((nodes & 63) === 0 && Date.now() - t0 > b.maxMs)) out = true; };

  /* a finished hand (Gt, hypothetical: nothing paid out yet): the hero's value per opponent hand, from payout's split
     for each showdown result */
  function terminal(Gs, Gt, reach) {
    const V = new Float64Array(NC);
    if (Gt.handOver) { const u = fin(Gt, null); for (const k of K) V[k] = u; return V; }
    const uW = fin(Gt, { [h]: 1, [v]: 0 }), uT = fin(Gt, { [h]: 0, [v]: 0 }), uL = fin(Gt, { [h]: 0, [v]: 1 });
    if (Gs.street === 3) {
      const { hs, sc } = scoresOn(Gt.board);
      for (const k of K) if (reach[k] > 0) V[k] = hs > sc[k] ? uW : hs === sc[k] ? uT : uL;
      return V;
    }
    // all-in on the turn: run out over every river card
    const n = new Uint8Array(NC), board = Gs.board.slice(0, 4);
    for (const c of RC) {
      const { hs, sc } = scoresOn(board.concat([c]));
      for (const k of K) { if (!(reach[k] > 0) || PT.CA[k] === c || PT.CB[k] === c) continue; V[k] += hs > sc[k] ? uW : hs === sc[k] ? uT : uL; n[k]++; }
    }
    for (const k of K) if (n[k]) V[k] /= n[k];
    return V;
  }
  /* player i takes an action from Gs (pol: the bot's policy there, to track its own range with): the hero's value per
     opponent hand afterwards */
  function step(Gs, i, kind, to, reach, pol) {
    const Gn = lite(Gs);
    PT.act(Gn, i, kind, to);
    const ends = Gn.handOver || (Gn.roundOver && (Gs.street === 3 || Gn.players.filter(p => !p.folded && !p.allIn).length <= 1));
    if (ends) return terminal(Gs, Gn, reach);
    // the action as the game took it (a raise clamped, a check that is a call), tracked from the state before it as
    // game.js track does; the bot's policy here serves for its range under its own assumption
    const last = Gn.history[Gn.history.length - 1], to2 = last.kind === 'raise' ? last.to : to;
    for (const key of ['base', 'act']) {
      if (!Gs.trk[key][i]) continue;
      const w = Gs.trk[key][i].slice();
      PT.trackOne(Gs, i, last.kind, w, key, to2, i === v && key === asm ? pol : null);
      Gn.trk[key][i] = w;
    }
    if (!Gn.roundOver) return node(Gn, reach);
    // the turn is over with chips behind: every river card in turn
    const V = new Float64Array(NC), n = new Uint8Array(NC);
    for (const c of RC) {
      const r = new Float64Array(NC); let any = false;
      for (const k of K) if (reach[k] > 0 && PT.CA[k] !== c && PT.CB[k] !== c) { r[k] = reach[k]; any = true; }
      if (!any) continue;
      const Gc = lite(Gn);
      Gc.trk = { base: Gn.trk.base.map(x => x && x.slice()), act: Gn.trk.act.map(x => x && x.slice()) }; // the new street zeroes the river card's hands in place
      Gc.fixedBoard[4] = c;
      PT.nextStreet(Gc);
      Gc.roundOver = false;
      const Vc = node(Gc, r); if (!Vc) return null;
      for (const k of K) if (r[k] > 0) { V[k] += Vc[k]; n[k]++; }
    }
    for (const k of K) if (n[k]) V[k] /= n[k];
    return V;
  }
  function node(Gs, reach) {
    tick(); if (out) return null;
    if (Gs.toAct === h) {
      let best = null, bestS = -Infinity;
      for (const o of PT.heroOptions(Gs, h, BR_LATER)) {
        if (b.passive && o.kind !== 'check' && o.kind !== 'call') continue;
        const V = step(Gs, h, o.kind, o.to || 0, reach, null); if (!V) return null;
        let s = 0; for (const k of K) if (reach[k] > 0) s += reach[k] * V[k];
        if (s > bestS) { bestS = s; best = V; }
      }
      return best;
    }
    // the opponent splits its policy as botDecide does: a fold facing no bet is a check; a raise it cannot make, a call
    const pol = PT.policyFor(Gs, v, asm), L = PT.legal(Gs, v), raiseTo = pol.raiseTo || L.minTo;
    const P = [new Float64Array(NC), new Float64Array(NC), new Float64Array(NC)], m = [0, 0, 0];
    for (const k of K) {
      const x = reach[k]; if (!(x > 0)) continue;
      const f = pol.p[k * 3], c = pol.p[k * 3 + 1], r = pol.p[k * 3 + 2], t = f + c + r || 1;
      let F = f / t, C = c / t, R = r / t;
      if (L.toCall === 0) { C += F; F = 0; }
      if (!L.canRaise) { C += R; R = 0; }
      P[0][k] = F; P[1][k] = C; P[2][k] = R; m[0] += x * F; m[1] += x * C; m[2] += x * R;
    }
    // an action almost never taken (b.minShare of all the hands that started, over the river cards) is played as a check or call
    const least = b.minShare * tot * (Gs.street > G.street ? RC.length : 1);
    for (const a of [0, 2]) if (m[a] > 0 && m[a] < least && !(L.toCall > 0 && a === 0 && m[1] < m[0])) { for (const k of K) { P[1][k] += P[a][k]; P[a][k] = 0; } m[1] += m[a]; m[a] = 0; }
    const V = new Float64Array(NC), acts = [['fold', 0], [L.toCall > 0 ? 'call' : 'check', 0], ['raise', raiseTo]];
    for (let a = 0; a < 3; a++) {
      if (!(m[a] > 0)) continue;
      const r = new Float64Array(NC); for (const k of K) r[k] = reach[k] * P[a][k];
      const Vc = step(Gs, v, acts[a][0], acts[a][1], r, pol); if (!Vc) return null;
      for (const k of K) V[k] += P[a][k] * Vc[k];
    }
    return V;
  }

  // folding now: the reference (0) and, under ICM, the margin that turns prize equity into chips
  const Gf = lite(G); PT.act(Gf, h, 'fold', 0);
  const wonF = PT.payout(Gf, null).won, stF = Gf.players.map((p, j) => p.stack + wonF[j]), uF = util(stF);
  let margin = 1;
  if (G.prizes) {
    const d = Math.min(BB, stF[v], stF[h]), up = stF.slice(), dn = stF.slice(); up[h] += d; up[v] -= d; dn[h] -= d; dn[v] += d;
    margin = d > 0 ? Math.max((util(up) - util(dn)) / (2 * d), 1e-12) : 1;
  }
  const evs = [], pp = G.prizes ? [] : null;
  for (const o of opts) {
    if (o.kind === 'fold') { evs.push(0); if (pp) pp.push(uF); continue; }
    const V = step(G, h, o.kind, o.to || 0, reach0, null);
    if (!V) return { fail: `budget (${nodes} nodes, ${Date.now() - t0} ms)` };
    let s = 0; for (const k of K) s += reach0[k] * V[k];
    evs.push((s / tot - uF) / margin / BB);
    if (pp) pp.push(s / tot);
  }
  let eq = 0, eqW = 0;
  for (const full of G.street === 3 ? [G.board] : RC.map(c => G.board.concat([c]))) {
    const { hs, sc } = scoresOn(full), c = G.street === 3 ? -1 : full[4];
    for (const k of K) { const x = reach0[k]; if (!(x > 0) || PT.CA[k] === c || PT.CB[k] === c) continue; eqW += x; eq += x * (hs > sc[k] ? 1 : hs === sc[k] ? 0.5 : 0); }
  }
  let best = 0; evs.forEach((x, i) => { if (x > evs[best]) best = i; });
  return { evs, best, eq: eq / eqW, pp, nodes, ms: Date.now() - t0 };
}

Object.assign(PT, { tableBR, BR_BUDGET, BR_LATER });
})(typeof window !== 'undefined' ? window : globalThis);
