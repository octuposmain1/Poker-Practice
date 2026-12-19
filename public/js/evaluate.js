/* Evaluation: expected value (in big blinds) of each hero option, against the balanced baseline ("base")
   and against the opponents' actual styles ("act"). One-step lookahead with range tracking,
   equity vs each opponent combo, fold equity from opponent policies, realization for future streets,
   and ICM bubble factors in tournaments. */
(function (G) {
'use strict';
const PT = G.PT, BB = 100;

function cloneG(G) {
  const c = Object.assign({}, G);
  c.players = G.players.map(p => Object.assign({}, p));
  c.history = G.history.slice(); c.board = G.board.slice();
  c.trk = { base: G.trk.base.slice(), act: G.trk.act.slice() };
  c.hypo = true; c.roundOver = false; c.handOver = false;
  return c;
}
function hypoAct(G, h, kind, to) {
  const c = cloneG(G);
  if (kind !== 'fold') { c.trk.base[h] = G.trk.base[h].slice(); PT.trackFn(c, h, kind, to); }
  PT.act(c, h, kind, to);
  return c;
}
function respondersOf(c, h) {
  if (c.roundOver || c.toAct < 0) return [];
  const ord = c.street === 0 ? [...Array(c.n).keys()] : c.postOrd, out = [];
  const s = ord.indexOf(c.toAct);
  for (let k = 0; k < c.n; k++) {
    const q = c.players[ord[(s + k) % c.n]];
    if (q.i === h || q.folded || q.allIn) continue;
    if (!q.acted || q.committed < c.curBet) out.push(q.i);
  }
  return out;
}
function isIP(G, h, js) { const r = G.postOrd.indexOf(h); return js.every(j => G.postOrd.indexOf(j) < r); }

/* ---------- Options ---------- */
const r10 = x => Math.round(x / 10) * 10;
function fmtBB(chips) { const b = chips / BB; return (Math.abs(b - Math.round(b)) < 0.05 ? Math.round(b) : b.toFixed(1)) + 'bb'; }
/* The hero's postflop sizes: bets as shares of the pot, raises as multiples of the bet faced (the all-in is always
   added). sizes in heroOptions replaces them (table_br.js thins them on the later nodes of its best response). */
const HERO_SIZES = { bets: [0.33, 0.5, 0.75, 1, 1.5], raises: [2.5, 3.5] };
/* The most player h's raise can make anyone put in this street: the largest live opponent's committed chips plus its
   stack (at least the bet already faced). A raise to this or more plays exactly like the all-in, since the rest of it
   comes back uncalled. */
function coverTo(G, h) {
  const p = G.players[h]; let c = G.curBet;
  for (const q of G.players) if (q !== p && !q.folded) c = Math.max(c, q.committed + q.stack);
  return Math.min(c, p.committed + p.stack);
}
function heroOptions(G, h, sizes) {
  const p = G.players[h], L = PT.legal(G, h), pot = PT.effPot(G, h), opts = [];
  if (L.toCall > 0) opts.push({ kind: 'fold', label: 'Fold' });
  else opts.push({ kind: 'check', label: 'Check' });
  if (L.toCall > 0) {
    const lbl = G.street === 0 && G.nRaises === 0 ? (p.committed === BB / 2 && G.n > 2 && h === PT.sbIdx(G.n) ? 'Complete' : 'Limp') : 'Call';
    opts.push({ kind: 'call', label: (L.callAmt >= p.stack ? 'Call all-in ' : lbl + ' ') + fmtBB(L.callAmt) });
  }
  if (L.canRaise) {
    const tos = [];
    if (G.street === 0) {
      const eff = PT.effStack(G, h);
      if (G.nRaises === 0) {
        let lim = 0; for (const q of G.players) if (q !== p && !q.folded && q.acted && q.committed === G.curBet && q.i !== PT.bbIdx(G.n)) lim++;
        const isSB = G.n > 2 && h === PT.sbIdx(G.n);
        let sizes = isSB ? [2.5, 3, 3.5] : [2, 2.5, 3];
        if (eff <= 25) sizes = [2, 2.2];
        if (eff <= 12) sizes = [2];
        if (L.toCall === 0) sizes = [3, 4, 5].map(x => x + lim - 1);
        for (const s of sizes) tos.push(r10((s + (L.toCall === 0 ? 0 : lim)) * BB));
      } else if (G.nRaises === 1) {
        let callers = 0; for (const q of G.players) if (q !== p && !q.folded && q.acted && q.committed === G.curBet && q.i !== G.aggressor) callers++;
        for (const m of [3, 4]) tos.push(r10(G.curBet * m + callers * G.curBet));
      } else if (G.nRaises === 2) { tos.push(r10(G.curBet * 2.2), r10(G.curBet * 2.6)); }
    } else {
      const S = sizes || HERO_SIZES;
      if (L.toCall === 0) { for (const f of S.bets) tos.push(p.committed + Math.max(BB, r10(f * pot))); }
      else { for (const m of S.raises) tos.push(r10(G.curBet * m)); }
    }
    // sizes near or beyond what the opponents can match are the all-in: one option, not several with the same value
    const cover = coverTo(G, h);
    for (let to of tos) {
      if (to < L.minTo) to = L.minTo;
      if (to >= cover * 0.9) to = L.maxTo;
      if (to <= p.committed + L.toCall) continue;
      if (!opts.some(o => o.kind === 'raise' && o.to === to)) opts.push({ kind: 'raise', to });
    }
    if (!opts.some(o => o.kind === 'raise' && o.to === L.maxTo)) opts.push({ kind: 'raise', to: L.maxTo });
    for (const o of opts) if (o.kind === 'raise') o.label = raiseLabel(G, h, o.to);
  }
  opts.forEach(o => o.key = o.kind + (o.kind === 'raise' ? ':' + o.to : ''));
  return opts;
}
function raiseLabel(G, h, to) {
  const p = G.players[h], L = PT.legal(G, h);
  if (to >= L.maxTo) return 'All-in ' + fmtBB(to);
  if (G.street > 0 && G.curBet === 0) { const pct = Math.round(100 * (to - p.committed) / PT.effPot(G, h)); return 'Bet ' + fmtBB(to) + ' (' + pct + '%)'; }
  return (G.street === 0 && G.nRaises === 0 ? 'Raise to ' : G.street > 0 && G.nRaises === 0 ? 'Bet ' : 'Raise to ') + fmtBB(to);
}

/* ---------- Postflop equity vs every opponent combo ---------- */
/* flop: combo evaluations allowed per hero decision. Against two or more opponents the per-runout equity (multiEquity)
   is only as good as the runout sample: on section 6's three-way flops, 330,000 left it 0.33 points from the same rule
   over every runout, 1,000,000 0.08 (112 against 241 ms per evaluation in Node) */
const MC_WORK = 330000, MC_WORK_MULTI = 1000000;
function comboEquities(G, h, vis) {
  const hero = G.players[h].hand, board = G.board, st = G.street;
  const dead = new Uint8Array(52); dead[hero[0]] = dead[hero[1]] = 1; for (const c of board) dead[c] = 1;
  const deck = []; for (let c = 0; c < 52; c++) if (!dead[c]) deck.push(c);
  const lists = vis.map(j => {
    const a = G.trk.base[j], b = G.trk.act[j];
    let mx = 0; for (let k = 0; k < PT.NC; k++) { const x = Math.max(a[k], b ? b[k] : 0); if (x > mx) mx = x; }
    const out = [];
    for (let k = 0; k < PT.NC; k++) { if (dead[PT.CA[k]] || dead[PT.CB[k]]) continue; if (Math.max(a[k], b ? b[k] : 0) > mx * 2e-3) out.push(k); }
    return out;
  });
  let runouts = [];
  if (st === 3) runouts = [[]];
  else if (st === 2) runouts = deck.map(c => [c]);
  else {
    /* Flop: a stratified sample of the turn+river pairs, without replacement. With the 47 live cards in a shuffled
       ring, offset d pairs each card with the one d places on; offsets 1..23 cover all 1,081 pairs exactly once and
       every offset uses each card exactly twice. D offsets cost about 47*D*combos evaluations; small ranges get
       the exact enumeration. */
    const tot = lists.reduce((s, l) => s + l.length, 0), m = deck.length, half = (m - 1) >> 1;
    const D = Math.max(Math.min(6, half), Math.min(half, Math.floor((vis.length >= 2 ? MC_WORK_MULTI : MC_WORK) / (m * Math.max(tot, 1)))));
    const ring = deck.slice();
    for (let i = m - 1; i > 0; i--) { const j = PT.rint(i + 1); const t = ring[i]; ring[i] = ring[j]; ring[j] = t; }
    const offs = []; for (let d = 1; d <= half; d++) offs.push(d);
    for (let i = offs.length - 1; i > 0; i--) { const j = PT.rint(i + 1); const t = offs[i]; offs[i] = offs[j]; offs[j] = t; }
    for (let q = 0; q < D; q++) { const d = offs[q]; for (let i = 0; i < m; i++) runouts.push([ring[i], ring[(i + d) % m]]); }
  }
  const eq = vis.map(() => new Float32Array(PT.NC)), cnt = vis.map(() => new Float32Array(PT.NC));
  // against two or more opponents, each runout's result against each combo (0 win, 1 tie, 2 loss, 3 blocked by the
  // runout), for multiEquity
  const multi = vis.length >= 2, out = multi ? lists.map(l => new Uint8Array(runouts.length * l.length)) : null;
  const full = board.slice();
  runouts.forEach((ro, r) => {
    full.length = board.length; for (const c of ro) full.push(c);
    const hs = PT.eval2b(hero[0], hero[1], full);
    for (let vi = 0; vi < vis.length; vi++) {
      const E = eq[vi], C = cnt[vi], L = lists[vi], O = multi ? out[vi] : null, base = r * L.length;
      for (let p = 0; p < L.length; p++) {
        const k = L[p], a = PT.CA[k], b = PT.CB[k];
        if (ro.length && (a === ro[0] || b === ro[0] || a === ro[1] || b === ro[1])) { if (O) O[base + p] = 3; continue; }
        const vs = PT.eval2b(a, b, full), o = hs > vs ? 0 : hs === vs ? 1 : 2;
        E[k] += o === 0 ? 1 : o === 1 ? 0.5 : 0; C[k]++;
        if (O) O[base + p] = o;
      }
    }
  });
  for (let vi = 0; vi < vis.length; vi++) for (let k = 0; k < PT.NC; k++) eq[vi][k] = cnt[vi][k] > 0 ? eq[vi][k] / cnt[vi][k] : 0.5;
  return { eq, dead, ro: multi ? { R: runouts.length, lists, out } : null };
}
/* The hero's equity against several opponents at once (B8), from comboEquities' per-runout results. On each runout,
   each opponent j is beaten with chance B_j and ties with chance T_j, from its weights w over its combos (blocked
   ones left out); an opponent who is in the pot only with probability q counts as beaten otherwise. Across the
   opponents, f[m] is the chance that the hero has lost to nobody and tied m of them (O(k²) per runout), and a tie
   with m opponents pays 1/(m+1). The runouts are averaged. Opponents' hands are taken as independent of each other
   (their shared cards are not removed), as in the product of heads-up equities this replaces; on a runout where an
   opponent who may be in has no live weight, the runout is left out. opps: [{ vi (index into vis), w (over all
   combos), q }]. Returns null when no runout counts. */
function multiEquity(ro, opps) {
  const k = opps.length, f = new Float64Array(k + 1);
  let sum = 0, n = 0;
  for (let r = 0; r < ro.R; r++) {
    f.fill(0); f[0] = 1;
    let live = true;
    for (let j = 0; j < k; j++) {
      const o = opps[j];
      if (!(o.q > 0)) continue;
      const L = ro.lists[o.vi], O = ro.out[o.vi], w = o.w, base = r * L.length;
      let tw = 0, ww = 0, wt = 0;
      for (let p = 0; p < L.length; p++) { const c = O[base + p]; if (c === 3) continue; const x = w[L[p]]; if (!x) continue; tw += x; if (c === 0) ww += x; else if (c === 1) wt += x; }
      if (!(tw > 0)) { live = false; break; }
      const B = 1 - o.q + o.q * ww / tw, T = o.q * wt / tw;
      for (let m = j + 1; m >= 1; m--) f[m] = f[m] * B + f[m - 1] * T;
      f[0] *= B;
    }
    if (!live) continue;
    let e = 0; for (let m = 0; m <= k; m++) e += f[m] / (m + 1);
    sum += e; n++;
  }
  return n ? sum / n : null;
}

/* The hero's preflop equity against several opponents at once. Each opponent j is in the pot with chance q (its
   choices taken as independent), then holding a hand from its class weights w (its calling range, or its whole range
   when it has no decision left) and adding c chips to the pot; e is its exact heads-up equity against w. Returns the
   chance that nobody is in plus, over the pots that are contested, the hero's equity weighted by each pot's size:
     P0 + (1 − P0) · Σ P(S) eq(S) pot(S) / Σ P(S) pot(S)   over the non-empty sets S of opponents in,
   so that combine()'s share times its expected called pot is the expected pot the hero wins (a share of a three-way
   pot is smaller and the pot bigger; averaging the two apart would overstate it). Nobody in and exactly one in are
   exact; two or more in come from deals: a set S drawn given that two or more are in, a hand for each member only
   (folders' cards stay in the deck), drawn by its weights among the cards not out, and five board cards, ties split.
   This replaces the product of heads-up equities, which treated beating each opponent as independent although they
   share one board (T5s against three limpers and three players behind read about 1%). The deals use their own seeded
   generator (from the hero's cards), so a grade is reproducible, every option sees the same deals, and the game's
   random stream is untouched. Returns null when no deal can be made (ranges too tight to share out). */
const PRE_MC = 4000, CLS_COMBOS = [];
for (let k = 0; k < PT.NC; k++) (CLS_COMBOS[PT.CCL[k]] || (CLS_COMBOS[PT.CCL[k]] = [])).push(k);
function preMultiEquity(hero, opps, potNow, nDeals) {
  const k = opps.length, h0 = hero[0], h1 = hero[1], pot0 = potNow > 0 ? potNow : 1; // no pot given: plain equity
  const cOf = o => o.c || 0;
  let P0 = 1; for (const o of opps) P0 *= 1 - o.q;
  let num = 0, den = 0, P1 = 0; // Σ P(S) eq(S) pot(S) and Σ P(S) pot(S), over S non-empty
  for (let j = 0; j < k; j++) {
    if (!(opps[j].q > 0)) continue;
    let p = opps[j].q; for (let i = 0; i < k; i++) if (i !== j) p *= 1 - opps[i].q;
    P1 += p; num += p * opps[j].e * (pot0 + cOf(opps[j])); den += p * (pot0 + cOf(opps[j]));
  }
  const P2 = Math.max(0, 1 - P0 - P1);
  const live = opps.filter(o => o.q > 0), m = live.length;
  if (m >= 2 && P2 > 1e-7) {
    // suffix table: tail[j][n], the chance that n or more of live[j..] are in (n = 0, 1, 2)
    const tail = new Float64Array((m + 1) * 3); tail[m * 3] = 1;
    for (let j = m - 1; j >= 0; j--) for (let n = 0; n < 3; n++) { const q = live[j].q; tail[j * 3 + n] = q * tail[(j + 1) * 3 + Math.max(0, n - 1)] + (1 - q) * tail[(j + 1) * 3 + n]; }
    // class sampling tables, without the hero's cards (each class weighted by its combos left)
    const tabs = live.map(o => {
      const cum = new Float64Array(169); let t = 0;
      for (let c = 0; c < 169; c++) {
        let n = 0; if (o.w[c] > 0) for (const x of CLS_COMBOS[c]) { const a = PT.CA[x], b = PT.CB[x]; if (a !== h0 && a !== h1 && b !== h0 && b !== h1) n++; }
        t += o.w[c] * n; cum[c] = t;
      }
      return { cum, t };
    });
    if (tabs.some(x => !(x.t > 0))) return null;
    let st = (0x9E3779B1 ^ Math.imul(h0 * 52 + h1 + 1, 2654435761)) >>> 0;
    const rnd = () => { st = (st + 0x6D2B79F5) >>> 0; let t = st; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const used = new Uint8Array(52), board = [0, 0, 0, 0, 0], inS = [];
    // fewer deals when two or more callers are unlikely: their part of the result is scaled by P2 anyway
    const N = nDeals || Math.max(400, Math.min(PRE_MC, Math.round(PRE_MC * Math.sqrt(P2) * 2)));
    let sEP = 0, sP = 0, n = 0;
    for (let d = 0; d < N; d++) {
      // the set, given two or more in
      inS.length = 0;
      for (let j = 0, need = 2; j < m; j++) {
        const q = live[j].q, pin = q * tail[(j + 1) * 3 + Math.max(0, need - 1)] / tail[j * 3 + need];
        if (rnd() < pin) { inS.push(j); need = Math.max(0, need - 1); }
      }
      /* the callers' hands together: redrawn as a whole when two share a card (the exact conditional given the set).
         Tight calling ranges (a few aces and kings for six players) rarely fit at once, so after a few tries each hand
         is redrawn on its own against the cards already out, which is nearly as good and always ends */
      let ok = false, pot = pot0;
      const ha = [], hb = [];
      for (let at = 0; at < 14 && !ok; at++) {
        const seq = at >= 6;
        used.fill(0); used[h0] = used[h1] = 1; ha.length = hb.length = 0;
        let fit = true;
        for (const j of inS) {
          const T = tabs[j];
          let got = false;
          for (let tries = 0; tries < (seq ? 30 : 1) && !got; tries++) {
            const r = rnd() * T.t; let lo = 0, hi = 168; while (lo < hi) { const mid = (lo + hi) >> 1; if (T.cum[mid] > r) hi = mid; else lo = mid + 1; }
            const L = CLS_COMBOS[lo], x = L[(rnd() * L.length) | 0], a = PT.CA[x], b = PT.CB[x];
            if (used[a] || used[b]) continue;
            used[a] = used[b] = 1; ha.push(a); hb.push(b); got = true;
          }
          if (!got) { fit = false; break; }
        }
        ok = fit;
      }
      if (ok) for (const j of inS) pot += cOf(live[j]);
      if (!ok) continue;
      for (let c = 0; c < 5; c++) { let x; do { x = (rnd() * 52) | 0; } while (used[x]); used[x] = 1; board[c] = x; }
      const hs = PT.eval2b(h0, h1, board);
      let ties = 0, lost = false;
      for (let i = 0; i < ha.length && !lost; i++) { const vs = PT.eval2b(ha[i], hb[i], board); if (vs > hs) lost = true; else if (vs === hs) ties++; }
      sEP += lost ? 0 : pot / (ties + 1); sP += pot; n++;
    }
    if (!n) return null;
    // the deals give E[eq·pot] and E[pot] given two or more in
    num += P2 * sEP / n; den += P2 * sP / n;
  }
  return den > 0 ? P0 + (1 - P0) * num / den : P0;
}

/* ---------- Opponent response summaries ---------- */
function villainsPre(c, h, asm, ctx) {
  const V = [], resp = respondersOf(c, h);
  for (const q of c.players) {
    if (q.i === h || q.folded) continue;
    const w = PT.rangeOf(c, q.i, asm);
    if (!resp.includes(q.i)) { V.push({ q, resp: false, eqAll: PT.eqComboVsRange(ctx.cls, ctx.av, w), wAll: w, callAdd: 0 }); continue; }
    const pol = PT.policyFor(c, q.i, asm);
    let sf = 0, sc = 0, sr = 0, tot = 0;
    const cw = new Float32Array(169), rw = new Float32Array(169);
    for (let k = 0; k < 169; k++) {
      const x = w[k] * ctx.av[k]; if (!x) continue;
      tot += x; sf += x * pol.p[k * 3]; sc += x * pol.p[k * 3 + 1]; sr += x * pol.p[k * 3 + 2];
      cw[k] = w[k] * pol.p[k * 3 + 1]; rw[k] = w[k] * pol.p[k * 3 + 2];
    }
    tot = tot || 1;
    V.push({ q, resp: true, pf: sf / tot, pc: sc / tot, pr: sr / tot, eqCall: PT.eqComboVsRange(ctx.cls, ctx.av, cw), eqRaise: PT.eqComboVsRange(ctx.cls, ctx.av, rw), rw, cw, callAdd: Math.min(c.curBet - q.committed, q.stack), raiseTo: pol.raiseTo, order: resp.indexOf(q.i) });
  }
  return V.sort((a, b) => (a.resp ? a.order : -1) - (b.resp ? b.order : -1));
}
function villainsPost(c, h, asm, ctx) {
  const V = [], resp = respondersOf(c, h), dead = ctx.dead, bi = PT.boardInfo(c.board);
  for (const q of c.players) {
    if (q.i === h || q.folded) continue;
    const w = PT.rangeOf(c, q.i, asm), E = ctx.eqC[q.i];
    if (!resp.includes(q.i)) {
      let s = 0, t = 0;
      for (const k of bi.live) { if (dead[PT.CA[k]] || dead[PT.CB[k]] || !w[k]) continue; s += w[k] * E[k]; t += w[k]; }
      V.push({ q, resp: false, eqAll: t ? s / t : 0.5, wAll: w, callAdd: 0 }); continue;
    }
    const pol = PT.policyFor(c, q.i, asm, w), cw = ctx.ro ? new Float32Array(PT.NC) : null; // cw: the calling hands' weights, for multiEquity
    let sf = 0, sc = 0, sr = 0, tot = 0, ec = 0, er = 0;
    for (const k of bi.live) {
      if (dead[PT.CA[k]] || dead[PT.CB[k]]) continue;
      const x = w[k]; if (!x) continue;
      const pf = pol.p[k * 3], pc = pol.p[k * 3 + 1], pr = pol.p[k * 3 + 2];
      tot += x; sf += x * pf; sc += x * pc; sr += x * pr; ec += x * pc * E[k]; er += x * pr * E[k];
      if (cw) cw[k] = x * pc;
    }
    tot = tot || 1;
    V.push({ q, resp: true, pf: sf / tot, pc: sc / tot, pr: sr / tot, eqCall: sc > 0 ? ec / sc : 0.5, eqRaise: sr > 0 ? er / sr : 0.3, cw, callAdd: Math.min(c.curBet - q.committed, q.stack), raiseTo: pol.raiseTo, order: resp.indexOf(q.i) });
  }
  return V.sort((a, b) => (a.resp ? a.order : -1) - (b.resp ? b.order : -1));
}

/* ---------- Combine responses into EV ---------- */
/* ICM: losses are scaled by the bubble factor against the opponent who would win the chips (ctx.bf(j, lose, win); 1 in
   cash games), for what the hero would lose to that caller (its own capped risk) and win from it. When several may call,
   the factors are weighted by how often each continues. */
function combine(G, h, c, A, V, ctx, role) {
  const hp = c.players[h], heroMax = hp.total + hp.stack;
  /* Uncalled chips. When the hero covers everyone left, the part of its bet beyond the biggest opponent stack always
     comes back: it is neither at risk nor in the pot. When the hero is covered, each opponent's chips beyond the hero's
     own most go to a side pot the hero can't win. (The two can't happen at once.) */
  let maxOppT = 0; for (const q of c.players) if (q.i !== h && !q.folded) maxOppT = Math.max(maxOppT, q.total + q.stack);
  const excess = Math.max(0, hp.total - maxOppT);
  A -= excess;
  let potNow = c.deadAnte + hp.total - excess;
  for (const q of c.players) if (q.i !== h) potNow += Math.min(q.total, heroMax);
  const callAdd = v => Math.max(0, Math.min(v.q.total + v.callAdd, heroMax) - Math.min(v.q.total, heroMax));
  /* pw: the hero's share of the pot when it is contested, win: chips won beyond its own, lose: its own chips in.
     With rake (G.rake) the pot the hero wins, win + lose, loses rakeOf of itself (on top of base chips already in a pot
     this extends); a contested pot always sees a flop, so preflop too. */
  const outB = (BF, pw, win, lose, base) => pw * (win - (ctx.rk ? ctx.rk((base || 0) + win + lose) - ctx.rk(base || 0) : 0)) - BF * (1 - pw) * lose;
  /* everybody folds to the hero: it takes the pot, less rake after a flop (no flop, no drop) on what was called */
  let calledTop = 0; for (const q of c.players) if (q.i !== h) calledTop = Math.max(calledTop, Math.min(q.total, heroMax));
  const winAll = potNow - A - (ctx.rk && G.street > 0 ? ctx.rk(potNow - Math.max(0, hp.total - excess - calledTop)) : 0);
  let maxOpp = 0; for (const v of V) maxOpp = Math.max(maxOpp, v.q.stack + v.q.committed - hp.committed);
  let PnoR = 1; for (const v of V) if (v.resp) PnoR *= 1 - v.pr;
  const h0 = G.players[h].total, capOf = v => v.q.total + (v.resp ? v.callAdd : 0), others = potNow - (hp.total - excess);
  let P0 = 1, Eprod = 1, add = 0, nexp = 0, bfW = 0, bfS = 0;
  const multi = ctx.ro && V.length >= 2 ? [] : null, pre = G.street === 0 && ctx.hand && V.length >= 2 ? [] : null;
  for (const v of V) {
    const den = v.resp ? v.pc + v.pf : 1, qq = v.resp ? (den > 1e-9 ? v.pc / den : 0) : 1, e = v.resp ? v.eqCall : v.eqAll;
    P0 *= 1 - qq; Eprod *= qq * e + 1 - qq; add += qq * callAdd(v); nexp += qq;
    if (ctx.icm && qq > 0) { bfS += qq * ctx.bf(v.q.i, Math.max(0, Math.min(hp.total, capOf(v)) - h0), others + h0 + callAdd(v)); bfW += qq; }
    if (multi) multi.push({ vi: ctx.viOf[v.q.i], w: v.resp ? v.cw : v.wAll, q: qq });
    if (pre) pre.push({ w: v.resp ? v.cw : v.wAll, e, q: qq, c: callAdd(v) });
  }
  /* Against two or more opponents after the flop: the equity against them together, per runout with ties split (B8),
     in place of the product of heads-up equities (which underestimates it, section 6 of docs/accuracy). Either way it
     includes the chance that nobody calls, P0, as a win. */
  if (multi && multi.every(o => o.vi != null && o.w)) { const e = multiEquity(ctx.ro, multi); if (e != null) Eprod = Math.max(P0, Math.min(1, e)); }
  // preflop, the same against the ranges by sampling (preMultiEquity)
  if (pre && pre.every(o => o.w) && pre.filter(o => o.q > 0).length >= 2) { const e = preMultiEquity(ctx.hand, pre, potNow); if (e != null) Eprod = Math.max(P0, Math.min(1, e)); }
  const BFc = bfW > 0 ? bfS / bfW : 1;
  /* ICM: the branches are valued in chips at the called pot's gain per chip (gain / w in bfAt), so the pot taken when
     everybody folds needs its own gain per chip against that one. Prize equity is concave in chips: a small pot is worth
     more per chip than a big one, so valuing it as plain chips undervalued fold equity (the lookahead shoved too little
     on bubbles and final tables; docs/accuracy section 7). Weighted over the callers like BFc. */
  let WGc = 1;
  if (ctx.icm && bfW > 0 && P0 > 1e-6 && winAll > 0) {
    let s = 0;
    for (const v of V) {
      const den = v.resp ? v.pc + v.pf : 1, qq = v.resp ? (den > 1e-9 ? v.pc / den : 0) : 1; if (!(qq > 0)) continue;
      const gC = PT.icmGainRate(G, h, v.q.i, others + h0 + callAdd(v)), gA = PT.icmGainRate(G, h, v.q.i, winAll);
      s += qq * (gC > 1e-12 ? Math.max(0.5, Math.min(3, gA / gC)) : 1);
    }
    WGc = s / bfW;
  }
  const out = (pw, win, lose, base) => outB(BFc, pw, win, lose, base);
  /* Chips lost when called: only up to the biggest stack among those who call (the rest of the hero's bet comes back).
     Callers in order of how much they can put in; each sets the risk when no bigger one calls. Expected over who calls,
     given that someone does. */
  let expRisk = 0, pAbove = 1;
  for (const v of V.slice().sort((a, b) => capOf(b) - capOf(a))) {
    const den = v.resp ? v.pc + v.pf : 1, qq = v.resp ? (den > 1e-9 ? v.pc / den : 0) : 1;
    expRisk += pAbove * qq * Math.max(0, Math.min(hp.total, capOf(v)) - h0); pAbove *= 1 - qq;
  }
  const Ac = P0 < 0.99999 ? expRisk / (1 - P0) : A;
  // probability that, given someone continues, nobody with position on the hero is among them
  let noIP = 1;
  for (const v of V) {
    if (isIP(c, h, [v.q.i])) continue;
    const den = v.resp ? v.pc + v.pf : 1, qq = v.resp ? (den > 1e-9 ? v.pc / den : 0) : 1;
    noIP *= 1 - qq;
  }
  let EVnoR, share = 1, potCalled = potNow, R = 1;
  const winAllV = winAll * WGc;
  if (P0 >= 0.99999) EVnoR = winAllV;
  else {
    share = (Eprod - P0) / (1 - P0); potCalled = potNow + add / (1 - P0);
    const pIP = Math.max(0, Math.min(1, (noIP - P0) / (1 - P0)));
    const nOpp = nexp / (1 - P0), effBehind = Math.min(hp.stack, Math.max(0, maxOpp - (c.curBet - hp.committed)));
    const spr = effBehind / potCalled;
    R = hp.allIn || effBehind <= 0 || V.every(v => v.q.allIn) ? 1 : pIP * ctx.R(share, spr, nOpp, true, role) + (1 - pIP) * ctx.R(share, spr, nOpp, false, role);
    /* A call that leaves a small SPR behind commits everyone (the bots answer such raises on equity too, blending in
       between PF.cmHi and PF.cmLo): the rest goes in later, so before the river the called branch is played as an all-in
       for the remaining stacks, by the same weight. */
    const F = PT.PF, live = effBehind > 0 && G.street < 3 && !hp.allIn;
    /* Preflop, a hand ahead of the callers' range also wins chips from the stack behind on later streets, which the
       one-step lookahead doesn't see: X chips more go in when called, X = PF.impW of the stack behind but at most
       PF.impSpr pots, for a share above one half (fully from PF.impFull). Valued like the rest of the called pot. */
    let EVn = P0 * winAllV + (1 - P0) * out(Math.min(1, R * share), potCalled - A, Ac);
    if (live && G.street === 0 && share > 0.5) {
      const X = F.impW * Math.min(effBehind, F.impSpr * potCalled) * Math.min(1, (share - 0.5) / (F.impFull - 0.5));
      EVn += (1 - P0) * Math.max(0, out(share, X * nOpp, X, potCalled));
    }
    const cw = live ? Math.max(0, Math.min(1, (F.cmHi - spr) / (F.cmHi - F.cmLo))) : 0;
    EVnoR = cw > 0 ? (1 - cw) * EVn + cw * (P0 * winAllV + (1 - P0) * out(Math.min(1, share), potCalled + effBehind * nOpp - A, Ac + effBehind)) : EVn;
  }
  let EVr = 0, prev = 1;
  const raises = [];
  for (const v of V) {
    if (!v.resp) continue;
    const Pf = prev * v.pr; prev *= 1 - v.pr;
    if (Pf < 1e-5) continue;
    const q = v.q, qMax = q.committed + q.stack;
    const Y = Math.min(Math.max(v.raiseTo, c.curBet), qMax), heroStreetMax = hp.committed + hp.stack;
    const heroCall = Math.min(Y, heroStreetMax) - hp.committed, qAdd = Math.min(Y, heroStreetMax) - q.committed;
    const pot2 = potNow + (Y - q.committed), potF = potNow + qAdd + heroCall;
    const allin2 = heroCall >= hp.stack || Y >= qMax;
    const R2 = allin2 ? 1 : ctx.R(v.eqRaise, Math.min(hp.stack - heroCall, qMax - Y) / potF, 1, isIP(c, h, [q.i]), role === 'limp' ? 'limp' : 'call');
    const bfQ = ctx.icm ? ctx.bf(q.i, A + heroCall, potF - A - heroCall) : 1, bfF = ctx.icm ? ctx.bf(q.i, A, potNow - A) : 1;
    const evFold = outB(bfF, 0, 0, A), evCall = outB(bfQ, Math.min(1, R2 * v.eqRaise), potF - A - heroCall, A + heroCall);
    const evJam = ctx.street === 0 && role === 'agg' && !allin2 && v.rw && PT.PF.reJam ? jamOverRaise(c, h, q, Y, potNow, A, v.rw, ctx) : -Infinity;
    const best = Math.max(evFold, evCall, evJam);
    raises.push({ name: q.name, i: q.i, p: Pf, to: Y, eq: v.eqRaise, resp: best === evFold ? 'fold' : best === evCall ? 'call' : 'jam', ev: best });
    EVr += Pf * best;
  }
  const ev = PnoR * EVnoR + EVr;
  return { ev: ev / BB, pAllFold: PnoR * P0, pNoRaise: PnoR, share, R, potCalled, raises, nResp: V.filter(v => v.resp).length, A, excess, lose: Ac };
}

/* Preflop, after raising, the hero may also answer a re-raise by moving all in (limp- or call-then-jam lines are not
   modelled: they need a trapping range the one-step read doesn't have). The re-raiser then calls with the part of its raising
   range that has the price against how the jam is read (the same read and air as an actual hero jam); the rest folds. */
function jamOverRaise(c, h, q, Y, potNow, A, rw, ctx) {
  const hp = c.players[h], heroMax = hp.committed + hp.stack, qMax = q.committed + q.stack;
  const callTo = Math.min(heroMax, qMax), heroAdd = callTo - hp.committed, cost = callTo - Y;
  if (heroAdd <= 0 || cost <= 0) return -Infinity;
  const pot2 = potNow + (Y - q.committed), potJ = pot2 + heroAdd + cost;
  const eff = callTo / BB, jw = PT.jamWidth(eff, 0, !!c.cfg.ante, true), wh = c.trk.base[h];
  const val = new Float32Array(169); for (let k = 0; k < 169; k++) val[k] = PT.softPct(k, jw);
  const tau0 = eff > 13 ? PT.jamAir(wh, jw, 1, true) : 2e-4, pw = new Float32Array(169);
  const T = PT.typeFor(c, q.i, ctx.asm), bfV = c.prizes ? PT.bfAt(c, q.i, h, cost, pot2 + heroAdd) : 1;
  // only the classes that carry real weight in the re-raising range need an equity read
  let mx = 0; for (let k = 0; k < 169; k++) { const x = rw[k] * ctx.av[k]; if (x > mx) mx = x; }
  const only = new Uint8Array(169); for (let k = 0; k < 169; k++) if (rw[k] * ctx.av[k] >= mx * 1e-3) only[k] = 1;
  const need = bfV * cost / (pot2 + heroAdd + bfV * cost), cw = new Float32Array(169);
  const callShare = tau => {
    for (let k = 0; k < 169; k++) pw[k] = wh[k] * (val[k] + tau);
    const eqv = PT.eqVsRangeAll(pw, only); let sc = 0, st = 0;
    for (let k = 0; k < 169; k++) { cw[k] = 0; const x = rw[k] * ctx.av[k]; if (!x || !only[k]) continue; const kc = PT.sig((eqv[k] - need - T.jamAdj) / 0.018); cw[k] = rw[k] * kc; st += x; sc += x * kc; }
    return st ? sc / st : -1;
  };
  let pc = callShare(tau0);
  if (pc < 0) return -Infinity;
  /* Deep, the read carries at least the air it takes for the re-raiser to stop a pure bluff (PF.airEq equity when
     called) from profiting, as for the hero's own jams (game.js enoughAir), up to PF.airOpenMax of the jam range:
     with the fixed share a limp-reraiser folded so often that T5s jamming 100bb over it read as +14bb. Deep (over
     25bb) and in chip EV only, like the open-jam rule. */
  if (eff > 25 && !c.prizes) {
    const eB = PT.PF.airEq, fStar = (heroAdd - eB * potJ) / (pot2 + heroAdd - eB * potJ);
    // already folding no more than a pure bluff needs, or a bluff that profits even when always called (f* <= 0), or never does (f* >= 1): no extra air
    if (1 - pc <= fStar + 1e-9 || !(fStar > 0 && fStar < 1)) { /* nothing to add */ }
    else {
      const capT = PT.airTau(wh, val, PT.PF.airOpenMax);
      if (capT > tau0 && 1 - callShare(capT) > fStar) pc = callShare(capT);
      else if (capT > tau0) {
        let lo = Math.log(tau0), hi = Math.log(capT);
        for (let it = 0; it < 8; it++) { const m = (lo + hi) / 2; if (1 - callShare(Math.exp(m)) > fStar) lo = m; else hi = m; }
        pc = callShare(Math.exp(hi));
      } else pc = callShare(tau0);
    }
  }
  const eq = pc > 1e-6 ? PT.eqComboVsRange(ctx.cls, ctx.av, cw) : 0;
  const bfJ = ctx.icm ? ctx.bf(q.i, A + heroAdd, potJ - A - heroAdd) : 1;
  const rkJ = ctx.rk ? ctx.rk(potJ) : 0; // called, the pot sees a flop
  return (1 - pc) * (pot2 - A) + pc * (eq * (potJ - A - heroAdd - rkJ) - bfJ * (1 - eq) * (A + heroAdd));
}
function evOption(G, h, o, asm, ctx) {
  ctx.asm = asm;
  if (o.kind === 'fold') return { ev: 0, pAllFold: 0, raises: [] };
  const c = hypoAct(G, h, o.kind, o.to);
  const A = c.players[h].total - G.players[h].total;
  const V = G.street === 0 ? villainsPre(c, h, asm, ctx) : villainsPost(c, h, asm, ctx);
  // 'limp' (the realization penalty for a passive entry) only for a voluntary preflop limp; checking an option is 'check'
  const role = o.kind === 'raise' ? 'agg' : o.kind === 'check' ? 'check' : G.street === 0 && G.nRaises === 0 ? 'limp' : 'call';
  return combine(G, h, c, A, V, ctx, role);
}

/* ---------- Heads-up solvers: the river exactly (river_cfr.js), the flop and turn one street deep (street_cfr.js) ---------- */
const RIVER_BUDGET = { maxMs: 120, maxIter: 600, target: 0.002, lockMs: 60 };
const RIVER_BR_MS = 1500, TURN_BR_MS = 30000; // the vs. Table best response's limits (a safety stop: rivers take tens of milliseconds)
/* The opponent left in a heads-up spot, or −1 */
function soleOpponent(G, h) {
  const vis = G.players.filter(q => q.i !== h && !q.folded).map(q => q.i);
  return vis.length === 1 ? vis[0] : -1;
}
/* The hero's whole-range strategy at the decision from a solver decision D, for the Ranges tab: per action (named
   like the hero's options), each starting-hand class's mix weighted by how often the hero gets here with each of its
   combos, and every reached combo's own mix. null when the solve can't give it. Plain typed arrays, so it crosses
   from the worker. */
function heroStrategy(D, opts, at) {
  try {
    const sp = D.spec, sn = D.snap; // the exact turn solve is freed before the grade: it hands over a snapshot of the decision
    const s = sn ? { strategyAt: id => id === sn.node ? sn.St : null, reachAt: id => id === sn.node ? sn.R : null } : D.sol;
    if (!s || !s.strategyAt || !s.reachAt || !sp.combos || D.node == null || D.node < 0) return null;
    const St = s.strategyAt(D.node), R = s.reachAt(D.node)[sp.hp], ca = sp.combos.a, cb = sp.combos.b;
    if (!St || !R || !ca || !cb) return null;
    const N = R.length, k = D.v.acts.length;
    if (St.length !== k * N || ca.length < N || cb.length < N) return null;
    // only a per-combo strategy (each combo's mix sums to 1) with finite reach: bucketed solves give neither
    let Rmx = 0; for (let i = 0; i < N; i++) { if (!Number.isFinite(R[i]) || R[i] < 0) return null; if (R[i] > Rmx) Rmx = R[i]; }
    if (!(Rmx > 0)) return null;
    const live = i => R[i] / Rmx > 1e-3; // hands under 0.1% of the most reached one are left off the grid (the same cutoff for checking and building)
    for (let i = 0; i < N; i++) { if (!live(i)) continue; let t = 0; for (let a = 0; a < k; a++) { const x = St[a * N + i]; if (!(x >= -1e-6 && x <= 1 + 1e-6)) return null; t += x; } if (Math.abs(t - 1) > 1e-3) return null; }
    const sz = a => Number.isFinite(a.to) && a.to > 0 ? ' ' + (a.to / BB).toFixed(1) + 'bb' : '';
    const labels = D.v.acts.map((a, j) => { const i = at.indexOf(j); return i >= 0 ? opts[i].label : a.kind === 'fold' ? 'Fold' : a.kind === 'check' ? 'Check' : a.kind === 'call' ? 'Call' : a.kind === 'allin' ? 'All-in' : a.kind === 'raise' ? 'Raise to' + sz(a) : 'Bet' + sz(a); });
    const kinds = D.v.acts.map(a => a.kind);
    const g = new Float64Array(169 * k), m = new Float64Array(169), nc = new Float64Array(169), ids = [], cs = [];
    for (let i = 0; i < N; i++) {
      const c = PT.classOf(ca[i], cb[i]); nc[c]++; // combos of the class the board leaves
      if (!live(i)) continue;
      const r = R[i] / Rmx; m[c] += r; ids.push(PT.CIDX[ca[i] * 52 + cb[i]]);
      for (let a = 0; a < k; a++) { const x = Math.min(1, Math.max(0, St[a * N + i])); g[a * 169 + c] += r * x; cs.push(x); } // clamp solver round-off
    }
    let mx = 0; for (let c = 0; c < 169; c++) { if (m[c] > 0) for (let a = 0; a < k; a++) g[a * 169 + c] /= m[c]; if (m[c] > mx) mx = m[c]; }
    if (!ids.length) return null;
    /* m: each class's share of the range (weights the overall mix); b: how often one of its hands gets here (reach per
       combo, so pairs and suited hands aren't dimmed for having fewer combos), 1 = the most reached */
    const b = new Float64Array(169); let bx = 0;
    for (let c = 0; c < 169; c++) { b[c] = nc[c] > 0 ? m[c] / nc[c] : 0; if (b[c] > bx) bx = b[c]; }
    for (let c = 0; c < 169; c++) { m[c] = mx > 0 && Number.isFinite(mx) ? m[c] / mx : 0; b[c] = bx > 0 && Number.isFinite(bx) ? b[c] / bx : 0; }
    return { labels, kinds, k, g: Float32Array.from(g), m: Float32Array.from(m), b: Float32Array.from(b), ids: Int16Array.from(ids), cs: Float32Array.from(cs) };
  } catch (e) { if (typeof console !== 'undefined') console.warn('heroStrategy:', e && e.message); return null; } // the grade still shows without the grid
}
/* Rows for the hero's options from a solver decision D (riverDecision or streetDecision), or null when an option has
   no action on the solver's tree. EVs are big blinds from this point with folding worth 0; the act rows best-respond
   to the opponent's style locked into its equilibrium strategy. */
function rowsFromDecision(G, h, opts, D, asmsLook, v, b, extra) {
  const acts = D.v.acts, eff = D.spec.eff;
  // each option's action on the tree; a bet beyond what the opponent can match plays as the all-in for their stack
  const at = opts.map(o => o.kind === 'raise' ? acts.findIndex(a => (a.kind === 'bet' || a.kind === 'raise') && a.to === Math.round(Math.min(o.to, eff))) : acts.findIndex(a => a.kind === o.kind));
  if (at.some(j => j < 0)) return null;
  const rowsOf = vv => {
    const bb = D.toBB(vv.vals), seen = new Set();
    return at.map((j, i) => {
      const o = opts[i], agg = o.kind === 'raise';
      const row = { ev: o.kind === 'fold' ? 0 : bb[j], raw: bb[j], freq: seen.has(j) ? 0 : vv.freq[j], pAllFold: agg ? vv.pFold[j] : 0, share: agg ? vv.share[j] : vv.eq, R: 1, raises: [], solver: true };
      if (D.spec.icm) row.pp = D.spec.icm.refs[D.spec.hp].e0 + D.spec.icm.refs[D.spec.hp].m * vv.vals[j]; // prize equity
      seen.add(j);
      return row;
    });
  };
  const res = { base: rowsOf(D.v) };
  if (asmsLook.includes('act')) res.act = D.lv ? rowsOf(D.lv) : res.base.map(r => Object.assign({}, r));
  const info = Object.assign({ iters: D.sol.iters, bestAt: D.sol.bestAt, stop: D.sol.stop, N: D.sol.N, nodes: D.sol.nodes, rerooted: D.rerooted, lineShare: D.share == null ? null : D.share, ms: D.sol.ms + (D.lockSol ? D.lockSol.ms : 0),
    engine: D.sol.engine || 'js',
    lock: D.lockSol ? { type: G.players[v].type, iters: D.lockSol.iters, expl: D.lockSol.exploitPct } : null,
    prizeTotal: D.spec.icm ? D.spec.icm.total : null, hero: extra && extra.buckets ? null : heroStrategy(D, opts, at) }, extra || {}); // the street solver's combos are bucketed: no per-hand strategy
  return { res, asms: Object.keys(res), expl: D.sol.exploitPct, eq: D.v.eq, eqAct: D.lv ? D.lv.eq : null, info, budget: b };
}
/* The vs. Table rows of a heads-up turn or river from the exact best response to the opponent as the game plays it
   (table_br.js), put on R in place of the style lock's; false when it can't be had (not loaded, out of time). */
function tableRows(R, br, G, v) {
  if (!br || br.fail) return false;
  R.res.act = br.evs.map((ev, i) => Object.assign({ ev, raw: ev, freq: i === br.best ? 1 : 0, pAllFold: 0, share: br.eq, R: 1, raises: [], solver: true }, br.pp ? { pp: br.pp[i] } : null));
  R.asms = Object.keys(R.res); R.eqAct = br.eq;
  R.info.lock = null; R.info.br = { type: G.players[v].type, nodes: br.nodes, ms: br.ms };
  return true;
}
const tableBR = (G, h, v, opts, asmsLook, maxMs) => PT.tableBR && lockTypeFor(G, v, asmsLook) ? PT.tableBR(G, h, opts, { maxMs }) : null;
const lockTypeFor = (G, v, asmsLook) => { const T = PT.typeFor(G, v, 'act'); return asmsLook.includes('act') && T !== PT.TYPES.reg ? T : null; };
/* River rows, or null when the solver can't take the spot (then the lookahead's rows stand).
   budget: { maxMs, maxIter, target, lockMs } for the solves. */
function riverRows(G, h, opts, budget, asmsLook) {
  if (!PT.riverDecision || G.street !== 3 || !G.riverStart) return null;
  const v = soleOpponent(G, h);
  if (v < 0) return null;
  const b = Object.assign({}, RIVER_BUDGET, budget || {}), solve = { maxMs: b.maxMs, maxIter: b.maxIter, target: b.target };
  // vs. Table: the best response (tens of milliseconds); the style lock only when that can't be had
  const br = tableBR(G, h, v, opts, asmsLook, RIVER_BR_MS), gotBR = !!br && !br.fail;
  const D = PT.riverDecision(G, h, 'base', opts.filter(o => o.kind === 'raise').map(o => o.to), { lockType: gotBR ? null : lockTypeFor(G, v, asmsLook), solve, lockSolve: Object.assign({}, solve, { maxMs: Math.min(b.maxMs, b.lockMs) }) });
  const R = D ? rowsFromDecision(G, h, opts, D, asmsLook, v, b) : null;
  if (R) tableRows(R, br, G, v);
  return R;
}
/* A heads-up flop or turn solve's lines to the end of the street, for E.handoff: game.js offerHandoff takes the next
   street's balanced ranges from the line the hand goes on along, instead of from the trackers. key, board and hero
   tie it to this hand at this decision; at: the history's length here (the lines start with the hero's action).
   Only the exact turn solve's lines are handed on. Street CFR's (PT.streetLines) made the river's ranges worse than
   the trackers' in section 8 of docs/accuracy (river EVs off by a median 44% of the pot against 22%), so tests build
   them with PT.handoffOf to measure, and the app does not. */
function handoffOf(G, h, spec, lines, from) {
  if (!lines || !lines.length || G.street < 1 || G.street > 2) return null;
  return { street: G.street, from, seats: spec.seats.slice(), at: G.history.length, key: PT.handoffKey(G.history), board: G.board.slice(),
    hero: { i: h, cards: G.players[h].hand.slice() }, eff: spec.eff, lines };
}
/* Flop and turn rows from the one-street solver, or null. budget: { maxMs (setup and both solves), maxIter, target,
   lockMs } (PT.STREET_BUDGET by default). t0 (Date.now()): when the evaluation started; the time already spent comes
   off maxMs, so the answer is ready within maxMs of the request. */
function streetRows(G, h, opts, budget, asmsLook, t0) {
  if (!PT.streetDecision || (G.street !== 1 && G.street !== 2) || !G.streetStart) return null;
  const v = soleOpponent(G, h);
  if (v < 0) return null;
  const b = Object.assign({}, PT.STREET_BUDGET, budget || {}), spent = t0 ? Math.max(0, Date.now() - t0) : 0;
  const D = PT.streetDecision(G, h, 'base', opts.filter(o => o.kind === 'raise').map(o => o.to), { lockType: lockTypeFor(G, v, asmsLook), budget: Object.assign({}, b, { maxMs: Math.max(20, b.maxMs - spent) }) });
  if (!D) return null;
  const pre = D.pre;
  const R = rowsFromDecision(G, h, opts, D, asmsLook, v, b, { ms: D.ms, setup: { ms: pre.ms }, buckets: [pre.BO, pre.BI], runouts: pre.runouts, exact: pre.exact, leaf: D.spec.leaf.describe(), leafKind: D.spec.leaf.kind });
  return R;
}
/* ---------- The deep grade: what a background worker computes after the quick one ---------- */
/* river: riverDecision run to 0.01% of the pot (the accuracy reference of docs/accuracy); turn: the exact turn solve
   (wasm_solver.js) to 0.2% of the pot, at most a minute per solve, kept if it reaches 0.5%, within a memory budget
   that leaves room in pkg-mt's 1 GB; at a line under 5% of the opponent's range, the decision solved again from that
   solve's reach for at most 8 seconds */
const DEEP_BUDGET = {
  river: { maxMs: 30000, maxIter: 50000, target: 0.0001, lockMs: 10000 },
  turn: { maxMs: 60000, maxIter: 3000, target: 0.002, keep: 0.005, maxBytes: 768 * 1048576, resolveShare: 0.05, resolveMs: 8000 }
};
/* Turn rows from the exact turn solve, or { fail: why }. The act rows (vs. Table) are the exact best response to the
   opponent's style (a few seconds), or the street solver's locked solve, as the quick grade has them, when that can't
   be had. */
function turnRows(G, h, opts, budget, asmsLook) {
  if (!PT.wasmTurnDecision || G.street !== 2 || !G.streetStart) return { fail: 'no exact turn solver' };
  const v = soleOpponent(G, h);
  if (v < 0) return { fail: 'not heads-up' };
  const b = Object.assign({}, DEEP_BUDGET.turn, budget || {});
  const D = PT.wasmTurnDecision(G, h, 'base', opts.filter(o => o.kind === 'raise').map(o => o.to), { solve: { maxMs: b.maxMs, maxIter: b.maxIter, target: b.target }, keep: b.keep, maxBytes: b.maxBytes, resolveShare: b.resolveShare, resolveMs: b.resolveMs });
  if (!D || D.fail) return { fail: D ? D.fail : 'no exact turn spot' };
  const R = rowsFromDecision(G, h, opts, D, asmsLook, v, b, { ms: D.ms, trees: D.sol.trees, sizes: D.sol.sizes, memory: D.sol.memory, fellBack: D.sol.fellBack || null, exact: true, resolved: D.resolved || null });
  if (!R) return { fail: 'an option is not on the exact tree' };
  R.handoff = handoffOf(G, h, D.spec, D.lines, 'Exact turn');
  delete R.res.act;
  if (asmsLook.includes('act') && !tableRows(R, tableBR(G, h, v, opts, asmsLook, TURN_BR_MS), G, v)) {
    const Q = streetRows(G, h, opts, null, asmsLook, Date.now());
    if (Q && Q.res.act) { R.res.act = Q.res.act; R.info.lock = Q.info.lock; R.info.actFrom = 'Street CFR'; R.eqAct = Q.eqAct; }
  }
  R.asms = Object.keys(R.res);
  return R;
}
/* Rows for the deep grade, or { fail: why } */
function deepRows(G, h, opts, budget, asmsLook) {
  if (G.street === 3) return riverRows(G, h, opts, Object.assign({}, DEEP_BUDGET.river, budget || {}), asmsLook) || { fail: 'no river solve' };
  if (G.street === 2) return turnRows(G, h, opts, budget, asmsLook);
  return { fail: 'only turns and rivers get a deep grade' };
}

/* Replace a lookahead evaluation's rows with a heads-up solver's, when one takes the spot (deep: the deep grade's) */
function useSolver(G, h, E, budget, t0, deep) {
  let R;
  if (deep) {
    R = deepRows(G, h, E.opts, budget, E.look ? E.lookAsms : E.asms);
    if (R.fail) { E.deepFail = R.fail; return false; }
  } else R = G.street === 3 ? riverRows(G, h, E.opts, budget, E.look ? E.lookAsms : E.asms)
    : G.street === 1 || G.street === 2 ? streetRows(G, h, E.opts, budget, E.look ? E.lookAsms : E.asms, t0 || Date.now()) : null;
  if (!R) return false;
  if (E.lazy) { if (!E.lookAsms) E.lookAsms = E.asms; } else if (!E.look) { E.look = E.res; E.lookAsms = E.asms; E.lookEq = E.eqNow; E.lookEqAct = E.eqAct; }
  // the chips each option puts in (A) and the part no one can match (excess) describe the option, not its value
  const risk = E.opts.map(o => riskOf(G, h, o));
  for (const a of R.asms) R.res[a].forEach((r, i) => { if (risk[i]) { r.A = risk[i].A; r.excess = risk[i].excess; } });
  E.handoff = R.handoff || null;
  E.res = R.res; E.asms = R.asms; E.method = G.street === 3 ? 'River CFR' : deep ? 'Exact turn' : 'Street CFR'; E.expl = R.expl; E.eqNow = R.eq; E.eqAct = R.eqAct == null ? null : R.eqAct; E.cfr = R.info; E.budget = R.budget;
  if (deep) E.deep = true;
  return true;
}
const SOLVED = { 'River CFR': 1, 'Street CFR': 1, 'Exact turn': 1 };
/* An option's chips in, as the lookahead bills them: what the hero adds (A) less what no opponent can match (excess) */
function riskOf(G, h, o) {
  if (o.kind === 'fold') return null;
  const c = hypoAct(G, h, o.kind, o.to), hp = c.players[h];
  let maxOppT = 0; for (const q of c.players) if (q.i !== h && !q.folded) maxOppT = Math.max(maxOppT, q.total + q.stack);
  const excess = Math.max(0, hp.total - maxOppT);
  return { A: hp.total - G.players[h].total - excess, excess };
}

/* ---------- Public: evaluate a decision ---------- */
/* o.budget: the heads-up solvers' limits (defaults RIVER_BUDGET on the river, PT.STREET_BUDGET on the flop and turn);
   tests pass an iteration cap with no time limit so that two machines (or a worker and the page) give identical answers.
   o.mode: 'dcfr' (default) solves heads-up flops, turns and rivers; 'fast' keeps the one-step lookahead there (for slow
   devices; short-stack push/fold, a table lookup and a 2 ms solve, stays). o.look: where a solver answers, also compute
   the lookahead's rows and keep them in E.look (tests compare the two; the app skips them to save the time).
   o.deep: the deep grade of a heads-up turn or river (DEEP_BUDGET; o.budget adjusts it): E.method 'Exact turn' or
   'River CFR' with E.deep set, or { fail: why } when it cannot be had (other spots, no WebAssembly for the turn, too
   big, not converged); it never falls back to a quicker method. o.extra: raise sizes (raise-to, chips) to add as
   custom options before solving, so they are on the solver's tree from the start. */
function evaluate(G, h, o) {
  const t0 = Date.now(), p = G.players[h], L = PT.legal(G, h), opts = heroOptions(G, h);
  if (o && o.extra && L.canRaise) for (const x of o.extra) {
    let to = Math.max(L.minTo, Math.min(L.maxTo, Math.round(x)));
    if (to >= coverTo(G, h)) to = L.maxTo; // plays as the all-in
    if (!opts.some(y => y.kind === 'raise' && y.to === to)) opts.push({ kind: 'raise', to, label: raiseLabel(G, h, to), custom: true, key: 'raise:' + to });
  }
  const vis = G.players.filter(q => q.i !== h && !q.folded).map(q => q.i);
  const ctx = { street: G.street, vis, icm: !!G.prizes, bf: (j, lose, win) => PT.bfAt(G, h, j, lose, win), rk: G.rake ? x => PT.rakeOf(G.rake, x) : null };
  /* the bubble factor shown with a call: against the player whose bet is faced, for the chips the call risks and the pot
     it can win; otherwise the largest against anyone left, for the stack the hero could get in against them */
  const BF = !G.prizes ? 1 : L.toCall > 0 && G.aggressor >= 0 && G.aggressor !== h ? PT.bfAt(G, h, G.aggressor, L.callAmt, PT.effPot(G, h))
    : vis.reduce((m, j) => { const r = Math.min(p.stack, G.players[j].stack + G.players[j].committed - p.committed); return r > 0 ? Math.max(m, PT.bfAt(G, h, j, r, PT.potOf(G) + r)) : m; }, 1);
  const asms = ['base'];
  if (vis.some(j => G.trk.act[j])) asms.push('act');
  // the pot the hero can actually win (a bet bigger than the hero's stack is only partly in play)
  const pot = PT.effPot(G, h), potRaw = PT.potOf(G);
  const need = L.toCall > 0 ? BF * L.callAmt / (pot + BF * L.callAmt) : 0;
  const E = { opts, res: null, asms, ctx, h, eqNow: null, eqAct: null, need, pot, potRaw, toCall: L.callAmt, BF, street: G.street, ms: 0, nOpp: vis.length, method: 'Lookahead' };
  E.mode = o && o.mode === 'fast' ? 'fast' : 'dcfr';
  /* A heads-up solver answers first; the lookahead runs only when no solver takes the spot (or when o.look asks for
     its rows too, kept in E.look), so the solver's budget is the whole wait */
  const solvable = E.mode === 'dcfr' && G.street > 0 && vis.length === 1;
  if (o && o.deep) {
    if (!(vis.length === 1 && (G.street === 2 || G.street === 3))) return { fail: 'only heads-up turns and rivers get a deep grade' };
    E.lazy = true; E.look = null;
    if (!useSolver(G, h, E, o.budget, t0, true)) return { fail: E.deepFail || 'no deep solve' };
    E.ms = Date.now() - t0;
    return E;
  }
  if (solvable && !(o && o.look)) { E.lazy = true; E.look = null; }
  if (!(E.lazy && useSolver(G, h, E, o && o.budget, t0))) {
    const tried = E.lazy;
    E.lazy = false; delete E.look;
    lookahead(G, h, E);
    if (solvable && !tried) useSolver(G, h, E, o && o.budget, t0);
  }
  if (G.street === 0 && !(PT.pushFoldRows && PT.pushFoldRows(G, h, E))) preflopTableRows(G, h, E);
  E.ms = Date.now() - t0;
  return E;
}
/* The hero's preflop decision from the preflop table (preflop_data.js), where the spot's live chart carries solved EVs
   (relative to folding): the fold, the call (or check) and the chart's raise (the all-in on a jam node, else the hero's
   option nearest the chart's size, within 15%) take the chart's EVs and its frequencies for the hero's class. Other
   sizes keep the lookahead's rows, as do the rows against the table's real styles ('act'). The lookahead's replaced
   rows stay in E.pfLook. */
function preflopTableRows(G, h, E) {
  if (G.street !== 0 || !PT.preflopPolicy || !E.res || !E.res.base) return false;
  const pol = PT.preflopPolicy(G, h, 'base', () => PT.prePolicy(PT.preView(G, h), PT.TYPES.reg)), tb = pol && pol.table;
  if (!tb || !tb.ev) return false;
  const me = G.players[h], k = PT.classOf(me.hand[0], me.hand[1]), L = PT.legal(G, h), opts = E.opts;
  const iF = opts.findIndex(o => o.kind === 'fold'), iC = opts.findIndex(o => o.kind === 'call' || o.kind === 'check');
  let iR = -1;
  if (L.canRaise && tb.jam) iR = opts.findIndex(o => o.kind === 'raise' && o.to >= L.maxTo);
  else if (L.canRaise && pol.raiseTo > 0) {
    let near = Infinity;
    opts.forEach((o, j) => { const d = o.kind === 'raise' ? Math.abs(o.to - pol.raiseTo) : Infinity; if (d < near && d <= Math.max(0.15 * pol.raiseTo, 50)) { near = d; iR = j; } });
  }
  const rows = [[iF, 0, 'fold'], [iC, 1, 'call'], [iR, 2, 'raise']].filter(r => r[0] >= 0);
  if (!rows.length) return false;
  E.pfLook = {};
  for (const [i, a, name] of rows) {
    E.pfLook[name] = E.res.base[i];
    E.res.base[i] = Object.assign({}, E.res.base[i], { ev: tb.ev[k * 3 + a], freq: pol.p[k * 3 + a], solver: true });
  }
  E.method = 'Preflop table'; E.table = { key: tb.key, depth: tb.depth, src: tb.src, d: tb.d };
  return true;
}
/* The one-step lookahead's rows for every option (and its context and equity now) */
function lookahead(G, h, E) {
  const p = G.players[h], ctx = E.ctx, vis = ctx.vis, opts = E.opts;
  if (G.street === 0) {
    ctx.cls = PT.classOf(p.hand[0], p.hand[1]);
    ctx.av = PT.availCounts(p.hand[0], p.hand[1]); ctx.hand = p.hand;
    ctx.R = (share, spr, nOpp, ip, role) => PT.rPre(ctx.cls, ip, share, spr, nOpp, role);
    ctx.ro = null;
  } else {
    const ce = comboEquities(G, h, vis);
    ctx.eqC = {}; ctx.viOf = {}; vis.forEach((j, vi) => { ctx.eqC[j] = ce.eq[vi]; ctx.viOf[j] = vi; }); ctx.dead = ce.dead; ctx.ro = ce.ro;
    ctx.R = (share, spr, nOpp, ip, role) => PT.rPost(G.street, ip, share, spr, nOpp, role);
  }
  const res = {};
  for (const a of E.asms) res[a] = opts.map(o => evOption(G, h, o, a, ctx));
  /* equity now against the balanced ranges and against the table's real ones (vs. Table): against several opponents
     after the flop, per runout with ties split (multiEquity); preflop, by sampling (preMultiEquity) */
  const eqVs = key => {
    const rng = j => (key === 'act' && G.trk.act[j]) || G.trk.base[j];
    if (ctx.ro) { const e = multiEquity(ctx.ro, vis.map((j, vi) => ({ vi, w: rng(j), q: 1 }))); if (e != null) return e; }
    if (G.street === 0 && vis.length >= 2) { const e = preMultiEquity(p.hand, vis.map(j => { const w = rng(j); return { w, e: PT.eqComboVsRange(ctx.cls, ctx.av, w), q: 1 }; })); if (e != null) return e; }
    let e = 1;
    for (const j of vis) {
      const w = (key === 'act' && G.trk.act[j]) || G.trk.base[j];
      if (G.street === 0) e *= PT.eqComboVsRange(ctx.cls, ctx.av, w);
      else { const bi = PT.boardInfo(G.board), Q = ctx.eqC[j]; let s = 0, t = 0; for (const k of bi.live) { if (ctx.dead[PT.CA[k]] || ctx.dead[PT.CB[k]] || !w[k]) continue; s += w[k] * Q[k]; t += w[k]; } e *= t ? s / t : 0.5; }
    }
    return e;
  };
  E.res = res; E.eqNow = eqVs('base'); E.eqAct = E.asms.includes('act') ? eqVs('act') : null;
  return E;
}
function evalCustom(G, h, E, to) {
  to = Math.round(to);
  const L = PT.legal(G, h);
  to = Math.max(L.minTo, Math.min(L.maxTo, to));
  if (to >= coverTo(G, h)) to = L.maxTo; // a raise no opponent can match in full plays as the all-in
  let o = E.opts.find(x => x.kind === 'raise' && x.to === to);
  if (o) return o;
  o = { kind: 'raise', to, label: raiseLabel(G, h, to), custom: true }; o.key = 'raise:' + to;
  E.opts.push(o);
  if (SOLVED[E.method]) {
    // the solver re-solves with the new size on the tree: every row changes
    if (E.look) E.look = E.lookAsms.reduce((m, a) => (m[a] = E.look[a].concat([evOption(G, h, o, a, E.ctx)]), m), {});
    if (useSolver(G, h, E, E.budget, 0, !!E.deep)) return o;
    // not solvable with this size (should not happen): back to the lookahead for every option, so rows stay comparable
    if (E.look) { E.res = E.look; E.asms = E.lookAsms; E.eqNow = E.lookEq; E.eqAct = E.lookEqAct == null ? null : E.lookEqAct; } else { E.asms = E.lookAsms || E.asms; lookahead(G, h, E); }
    E.method = 'Lookahead'; E.expl = null; E.cfr = null; E.lazy = false;
    return o;
  }
  for (const a of E.asms) E.res[a].push(evOption(G, h, o, a, E.ctx));
  return o;
}
function grade(G, h, E, chosen) {
  let idx = E.opts.findIndex(o => !o.custom && o.kind === chosen.kind && (o.kind !== 'raise' || o.to === chosen.to));
  if (idx < 0) idx = chosen.kind === 'raise' ? E.opts.indexOf(evalCustom(G, h, E, chosen.to)) : Math.max(0, E.opts.findIndex(o => o.kind === chosen.kind));
  const cand = E.opts.map((o, i) => i).filter(i => !E.opts[i].custom || i === idx);
  const top = arr => cand.reduce((b, i) => arr[i].ev > arr[b].ev + 1e-9 ? i : b, cand[0]);
  const base = E.res.base, bestI = top(base);
  const loss = Math.max(0, base[bestI].ev - base[idx].ev);
  let exploit = null;
  if (E.res.act) {
    const act = E.res.act, aI = top(act), gain = act[aI].ev - act[bestI].ev;
    if (aI !== bestI && gain >= 0.15) exploit = { idx: aI, gain, evAct: act[aI].ev, chosenAct: act[idx].ev, lossAct: Math.max(0, act[aI].ev - act[idx].ev) };
  }
  return { idx, bestI, loss, exploit, chosenEV: base[idx].ev, bestEV: base[bestI].ev };
}

/* ---------- Classification for the leak report ---------- */
function context(G, h) {
  const L = PT.legal(G, h);
  if (G.street === 0) {
    const v = PT.preView(G, h);
    if (L.toCall > 0 && (v.facingAllIn || L.toCall >= G.players[h].stack)) return 'Preflop: facing an all-in';
    if (G.nRaises === 0) return L.toCall === 0 ? 'Preflop: limped pot, BB option' : v.eff <= 13 ? 'Preflop: push or fold' : (v.nLimpers ? 'Preflop: vs limpers' : 'Preflop: open first in');
    if (G.nRaises === 1) return v.isBB ? 'Preflop: BB vs open' : v.nCallers ? 'Preflop: squeeze spot' : 'Preflop: facing an open';
    if (G.nRaises === 2) return 'Preflop: facing a 3-bet';
    return 'Preflop: facing a 4-bet+';
  }
  const st = ['', 'Flop', 'Turn', 'River'][G.street];
  if (L.toCall === 0) return st + ': ' + (G.lastAgg === h ? 'betting as the aggressor' : 'first in or checked to');
  return st + ': ' + (G.nRaises >= 2 ? 'facing a raise' : 'facing a bet');
}
function errorType(a, b) {
  if (a.kind === b.kind) return a.kind === 'raise' ? 'Bet sizing' : null;
  if (a.kind === 'fold') return 'Folding too much';
  if (a.kind === 'call' && b.kind === 'fold') return 'Calling too loosely';
  if (a.kind === 'raise' && b.kind === 'fold') return 'Raising when you should fold';
  if (a.kind === 'raise') return 'Too aggressive';
  if (b.kind === 'raise') return 'Too passive';
  return 'Other';
}

Object.assign(PT, { HERO_SIZES, heroStrategy, evaluate, preflopTableRows, evalCustom, multiEquity, preMultiEquity, riverRows, streetRows, turnRows, handoffOf, RIVER_BUDGET, DEEP_BUDGET, SOLVED_METHODS: SOLVED, grade, heroOptions, coverTo, raiseLabel, fmtBB, decisionContext: context, errorType, hypoAct });
})(typeof window !== 'undefined' ? window : globalThis);
