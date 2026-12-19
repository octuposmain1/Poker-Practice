/* Coach v2: the facts an AI coach needs to teach a decision rather than read its EV table aloud, computed from the
   engine (never estimated by the model), and the prompt built from them.
     PT.coachFeatures(G, h, E, d, o) → cf    on the decision state G before the move, with the evaluation E and the
                                             graded decision d (gradeOf in app.js); o.hideTypes strips every
                                             opponent style (GTO mode)
     PT.coachPrompt(cf, level, o) → string   level: 'beginner' | 'intermediate' | 'advanced'; o.hideTypes: GTO view
     PT.COACH_SYSTEM                         the system prompt for providers that take one
   Pure (no DOM), so Node tests load it in a vm. Global: PT. */
(function (root) {
'use strict';
const PT = root.PT || (root.PT = {});
const BB = 100;
const r1 = x => Math.round(x * 10) / 10, pct = x => Math.round(x * 100);
const bb = c => r1(c / BB);
const STREET = ['Preflop', 'Flop', 'Turn', 'River'];
const SUIT_NAME = { s: 'spades', h: 'hearts', d: 'diamonds', c: 'clubs' };
const card = c => PT.RANKS[c >> 2] + PT.SUITS[c & 3];
const cat = s => s >> 20;
const wOf = (w, k) => (w.length === 169 ? w[PT.CCL[k]] : w[k]) || 0;

const COACH_SYSTEM = "You are a sharp no-limit hold'em coach. Use only the facts and numbers supplied; never invent or estimate ranges, equities, frequencies or statistics. Teach the mechanism behind the numbers (what the opponent's range holds, who folds and who calls, outs, blockers, position, stack depth, ICM, as far as the facts given cover them): do not just restate the EV ranking, and never give circular advice such as 'trust the engine'. Follow the requested format exactly.";

/* ---------- ranges ---------- */
/* The opponent the decision is mostly about: the player whose bet is faced, else the only one left, else the last
   preflop raiser still in, else the first live opponent */
function primaryOpp(G, h) {
  const live = G.players.filter(q => q.i !== h && !q.folded).map(q => q.i);
  if (!live.length) return -1;
  if (G.aggressor >= 0 && G.aggressor !== h && live.includes(G.aggressor)) return G.aggressor;
  if (live.length === 1) return live[0];
  if (G.preAgg >= 0 && live.includes(G.preAgg)) return G.preAgg;
  // otherwise the next live player after the hero in the postflop order (independent of seat numbers)
  const ord = G.postOrd, n = ord.length, at = ord.indexOf(h);
  for (let k = 1; k <= n; k++) { const q = ord[(at + k) % n]; if (live.includes(q)) return q; }
  return live[0];
}
/* top hand classes by weight among combos ks (weights x), as "AKs, AQo, JJ" */
function topClasses(ks, xs, n) {
  const m = new Map();
  for (let i = 0; i < ks.length; i++) { const c = PT.CCL[ks[i]]; m.set(c, (m.get(c) || 0) + xs[i]); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n || 3).map(e => PT.className(e[0]));
}
/* Preflop: the range's width and what it is made of, by hand families that sum to 100% */
const PRE_FAM = [
  ['big pairs (TT+)', (r, s, p) => p && r[0] >= 8],
  ['small and middle pairs (22-99)', (r, s, p) => p],
  ['big aces (AT+)', (r, s, p) => r[0] === 12 && r[1] >= 8],
  ['small aces (A2-A9)', (r, s, p) => r[0] === 12],
  ['other broadways (KQ-JT)', (r, s, p) => r[1] >= 8],
  ['suited connectors and gappers', (r, s, p) => s && r[0] - r[1] <= 3],
  ['other hands', () => true]
];
function preRange(w, hero) {
  const av = PT.availCounts(hero[0], hero[1]), fam = PRE_FAM.map(f => ({ name: f[0], w: 0, ks: [], xs: [] }));
  let tot = 0, all = 0;
  for (let c = 0; c < 169; c++) {
    const wc = w.length === 169 ? w[c] : avgClass(w, c, hero), n = av[c]; all += n;
    if (!(wc > 0) || !n) continue;
    const x = wc * n; tot += x;
    const r = PT.classRanks(c), s = PT.classIsSuited(c), p = PT.classIsPair(c);
    const f = fam[PRE_FAM.findIndex(t => t[1](r, s, p))];
    f.w += x; f.ks.push(PT.CLASS_COMBOS[c][0]); f.xs.push(x);
  }
  if (!(tot > 0)) return null;
  return {
    widthPct: pct(tot / all),
    buckets: fam.filter(f => f.w / tot >= 0.005).map(f => ({ name: f.name, pct: pct(f.w / tot), ex: topClasses(f.ks, f.xs, 3) }))
  };
}
function avgClass(w, c, hero) {
  let s = 0, n = 0;
  for (const k of PT.CLASS_COMBOS[c]) { const a = PT.CA[k], b = PT.CB[k]; if (a === hero[0] || a === hero[1] || b === hero[0] || b === hero[1]) continue; s += w[k]; n++; }
  return n ? s / n : 0;
}
/* Postflop: the opponent's range split against the hero's hand into buckets that sum to 100%. On the river the
   comparison is the showdown; before it, the made hands now, with draws (PT.boardInfo's draw potential) apart. */
function postRange(w, hero, board, st) {
  const dead = new Uint8Array(52); for (const c of board) dead[c] = 1;
  const hs = PT.eval2b(hero[0], hero[1], board), boardCat = cat(PT.evalCards(Uint8Array.from(board), board.length));
  const bi = PT.boardInfo(board);
  // a hand is made only if it beats what the board alone plays: on a full board, the board's own five cards; on a
  // two-pair board, a pocket pair above the lower board pair also counts
  const boardVal = board.length === 5 ? PT.evalCards(Uint8Array.from(board), 5) : -1;
  const rk = board.map(c => c >> 2), lowPair = boardCat === 2 ? Math.min(...rk.filter((r, i) => rk.indexOf(r) !== i)) : -1;
  const single = rk.filter(r => rk.indexOf(r) === rk.lastIndexOf(r));
  const madeOf = (a, b, vs) => boardCat >= 4 ? boardVal >= 0 && vs > boardVal
    : boardCat !== 2 ? cat(vs) > boardCat
    : cat(vs) > 2 || (a >> 2 === b >> 2 && a >> 2 > lowPair) || [a, b].some(c => single.includes(c >> 2) && c >> 2 > lowPair);
  const B = { beats: { w: 0, ks: [], xs: [], cats: {} }, ties: { w: 0, ks: [], xs: [] }, draws: { w: 0, ks: [], xs: [] }, weaker: { w: 0, ks: [], xs: [] }, airAhead: { w: 0, ks: [], xs: [] }, air: { w: 0, ks: [], xs: [] } };
  let tot = 0, blockedV = 0, blockedA = 0, totAll = 0, beatsAll = 0, airAll = 0;
  for (let k = 0; k < PT.NC; k++) {
    const a = PT.CA[k], b = PT.CB[k]; if (dead[a] || dead[b]) continue;
    const x = wOf(w, k); if (!(x > 0)) continue;
    const vs = PT.eval2b(a, b, board), made = madeOf(a, b, vs);
    // their made hands are ranked against the hero's hand; their unmade hands are draws or air even when their high
    // cards beat a hero who holds nothing either (their share of the air that is ahead is reported apart)
    const kind = vs === hs ? 'ties' : made || cat(hs) > boardCat && vs > hs ? (vs > hs ? 'beats' : 'weaker') : st < 3 && bi.pot[k] >= 0.12 ? 'draws' : vs > hs ? 'airAhead' : 'air';
    // card removal: the hero's cards block this combo
    const blk = a === hero[0] || a === hero[1] || b === hero[0] || b === hero[1];
    const bluff = kind === 'air' || kind === 'airAhead' || kind === 'draws';
    totAll += x; if (kind === 'beats') beatsAll += x; if (bluff) airAll += x;
    if (blk) { if (kind === 'beats') blockedV += x; if (bluff) blockedA += x; continue; }
    const o = B[kind]; o.w += x; o.ks.push(k); o.xs.push(x); tot += x;
    if (kind === 'beats') { const n = PT.CAT_NAME[cat(vs)]; o.cats[n] = (o.cats[n] || 0) + x; }
  }
  if (!(tot > 0)) return null;
  const name = { beats: 'made hands that beat you', ties: 'tie you', draws: 'draws', weaker: 'weaker made hands', airAhead: 'air with higher cards than yours', air: 'air (no pair or draw)' };
  const out = ['beats', 'ties', 'draws', 'weaker', 'airAhead', 'air'].filter(k => B[k].w / tot >= 0.005 && !(st === 3 && k === 'draws')).map(k => {
    const o = { key: k, name: name[k], pct: pct(B[k].w / tot), ex: topClasses(B[k].ks, B[k].xs, 3) };
    if (k === 'beats') o.by = Object.entries(B.beats.cats).filter(e => e[1] / tot >= 0.005).sort((p, q) => q[1] - p[1]).slice(0, 3).map(e => `${e[0].toLowerCase()} ${pct(e[1] / tot)}%`);
    return o;
  });
  const both = beatsAll >= 0.02 * totAll && airAll >= 0.02 * totAll; // removal compares two buckets that both exist
  return { buckets: out, block: both ? { valuePct: pct(blockedV / beatsAll), bluffPct: pct(blockedA / airAll) } : null, hs };
}

/* ---------- board ---------- */
function texture(board) {
  if (board.length < 3) return null;
  const suits = [0, 0, 0, 0]; let rmask = 0; for (const c of board) { suits[c & 3]++; rmask |= 1 << (c >> 2); }
  const mx = Math.max(...suits), fs = suits.indexOf(mx);
  const bits = []; bits.push(mx >= 5 ? `five ${SUIT_NAME[PT.SUITS[fs]]} (a flush on the board)` : mx === 4 ? `four ${SUIT_NAME[PT.SUITS[fs]]}` : mx === 3 ? `three ${SUIT_NAME[PT.SUITS[fs]]}` + (board.length === 3 ? ' (monotone)' : '') : mx === 2 && board.length < 5 ? 'two-tone' : board.length === 5 ? 'no flush possible' : 'rainbow');
  if (board.length - PT.POPC[rmask] > 0) bits.push('paired');
  let conn = 0; for (let h = 12; h >= 3; h--) { const win = (31 << Math.max(0, h - 4)) & 0x1fff; let c = 0, m = rmask & win; while (m) { m &= m - 1; c++; } conn = Math.max(conn, c); }
  // ace plays low for wheels
  if (rmask & (1 << 12)) { let c = 0, m = ((rmask << 1) | 1) & 31; while (m) { m &= m - 1; c++; } conn = Math.max(conn, c); }
  if (conn >= 3) bits.push(conn >= 5 ? 'a straight on the board' : conn === 4 ? 'four to a straight' : 'straight possible');
  return { text: bits.join(', '), flushSuit: mx >= 3 ? fs : -1, flushN: mx };
}
/* What the last card did to the opponent's range: the share of it that now has a straight or better and didn't
   before (turn and river) */
function lastCardEffect(w, hero, board) {
  if (board.length < 4) return null;
  const prev = board.slice(0, -1), dead = new Uint8Array(52); for (const c of board) dead[c] = 1; dead[hero[0]] = dead[hero[1]] = 1;
  const boardVal = board.length === 5 ? PT.evalCards(Uint8Array.from(board), 5) : -1; // a straight on the board is everyone's
  let tot = 0, got = 0; const ks = [], xs = [];
  for (let k = 0; k < PT.NC; k++) {
    const a = PT.CA[k], b = PT.CB[k]; if (dead[a] || dead[b]) continue;
    const x = wOf(w, k); if (!(x > 0)) continue; tot += x;
    const v = PT.eval2b(a, b, board), now = cat(v), was = cat(PT.eval2b(a, b, prev));
    if (now >= 4 && was < 4 && v > boardVal) { got += x; ks.push(k); xs.push(x); }
  }
  if (!(tot > 0) || got / tot < 0.01) return null;
  return { card: card(board[board.length - 1]), pct: pct(got / tot), ex: topClasses(ks, xs, 3) };
}
/* The hero's share of the opponent's range beaten (ties half) on a board */
function beatShare(hero, board, w, dead) {
  const hs = PT.eval2b(hero[0], hero[1], board);
  let t = 0, s = 0;
  for (let k = 0; k < PT.NC; k++) {
    const a = PT.CA[k], b = PT.CB[k]; if (dead[a] || dead[b]) continue;
    const x = wOf(w, k); if (!(x > 0)) continue;
    const vs = PT.eval2b(a, b, board); t += x; s += x * (hs > vs ? 1 : hs === vs ? 0.5 : 0);
  }
  return t > 0 ? s / t : 0;
}
/* Outs on the flop and turn: next cards that lift the hero's share of the opponent's range beaten by a clear margin
   (40% of what is left to gain, at least 10 points), so board-pairing cards that help everyone, and flush or
   straight cards that hurt, are not outs; a made hand already well ahead has none. Clean: afterwards the hero beats
   at least 70% of the range; dirty: under. */
function outs(hero, board, w) {
  if (board.length < 3 || board.length > 4) return null;
  const dead = new Uint8Array(52); for (const c of board) dead[c] = 1; dead[hero[0]] = dead[hero[1]] = 1;
  const s0 = beatShare(hero, board, w, dead);
  // a made hand well ahead has no outs; an unmade one (big cards, draws) keeps them however its high cards rank now
  if (s0 >= 0.8 && cat(PT.eval2b(hero[0], hero[1], board)) > cat(PT.evalCards(Uint8Array.from(board), board.length))) return null;
  const need = Math.max(0.1, 0.4 * (1 - s0)); // the lift that counts, smaller when already ahead
  const clean = [], dirty = [];
  for (let c = 0; c < 52; c++) {
    if (dead[c]) continue;
    const d2 = dead.slice(); d2[c] = 1;
    const s = beatShare(hero, board.concat([c]), w, d2);
    if (s < s0 + need) continue;
    (s >= 0.7 ? clean : dirty).push({ c: card(c), beat: pct(s) });
  }
  if (!clean.length && !dirty.length) return null;
  return { clean: clean.map(o => o.c), dirty: dirty.map(o => `${o.c} (then beats ${o.beat}%)`), nowPct: pct(s0) };
}
/* Flush blocker after the flop: on a board with three or more of a suit, the hero's highest card of that suit */
function flushBlocker(hero, board, tx) {
  if (!tx || tx.flushSuit < 0) return null;
  const s = tx.flushSuit, mine = hero.filter(c => (c & 3) === s).map(c => c >> 2).sort((a, b) => b - a);
  const onBoard = new Set(board.filter(c => (c & 3) === s).map(c => c >> 2));
  let nut = 12; while (onBoard.has(nut)) nut--;
  const sn = SUIT_NAME[PT.SUITS[s]].slice(0, -1), top = mine.length ? PT.RANKS[mine[0]] + PT.SUITS[s] : '';
  if (tx.flushN >= 5 && !(mine.length && mine[0] > Math.min(...onBoard))) return `the board itself is a ${sn} flush`;
  if (tx.flushN + mine.length >= 5) return mine[0] === nut ? `has the nut ${sn} flush (${top})` : `has a ${sn} flush with the ${top} (not the nut)`;
  const draw = board.length < 5 && tx.flushN + mine.length === 4 ? ` and a ${mine[0] === nut ? 'nut ' : ''}flush draw` : '';
  if (!mine.length) return `no ${sn} in hand (no flush blocker${board.length < 5 ? ' or draw' : ''})`;
  return mine[0] === nut ? `holds the nut ${sn} blocker (${top})${draw}` : `holds the ${top} (not the nut ${sn})${draw}`;
}
/* Flush draw on a two-tone flop or turn: both hole cards of the board's two-card suit */
function flushDraw(hero, board) {
  if (board.length < 3 || board.length > 4 || (hero[0] & 3) !== (hero[1] & 3)) return null;
  const s = hero[0] & 3, on = board.filter(c => (c & 3) === s);
  if (on.length !== 2) return null;
  const ranks = new Set(on.concat(hero).map(c => c >> 2)); let nut = 12; while (ranks.has(nut) && !hero.some(c => c >> 2 === nut)) nut--;
  return `${hero.some(c => c >> 2 === nut) ? 'a nut' : 'a'} ${SUIT_NAME[PT.SUITS[s]].slice(0, -1)} flush draw`;
}
/* Preflop removal: how much of the opponent's AA/KK/QQ/AK weight the hero's cards remove */
const PREMIUM = ['AA', 'KK', 'QQ', 'AKs', 'AKo'];
function preBlock(w, hero) {
  const av = PT.availCounts(hero[0], hero[1]), wc = c => (w.length === 169 ? w[c] : avgClass(w, c, [-1, -1])) || 0;
  let full = 0, left = 0, all = 0; const present = [];
  for (let c = 0; c < 169; c++) all += wc(c) * PT.classSize(c);
  for (const nm of PREMIUM) {
    const c = PT.parseClass(nm); if (c == null || c < 0 || !(wc(c) > 0)) continue;
    full += wc(c) * PT.classSize(c); left += wc(c) * av[c]; if (!present.includes(nm.slice(0, 2))) present.push(nm.slice(0, 2));
  }
  if (!(full > 0) || full / all < 0.03) return null; // premiums are a real part of their range
  const rm = 1 - left / full;
  return rm >= 0.15 ? `your ${hero.map(card).join(' ')} remove ${pct(rm)}% of their premium combos (${present.join('/')})` : null;
}

/* ---------- the line so far ---------- */
function lineText(G, h) {
  const out = []; let st = -1;
  for (const x of G.history) {
    if (x.kind === 'post') continue;
    if (x.street !== st) { st = x.street; if (st > 0) out.push(`[${STREET[st]} ${G.board.slice(0, st + 2).map(card).join(' ')}]`); }
    const p = G.players[x.i], who = x.i === h ? 'Hero' : `${p.name}`;
    let t;
    if (x.kind === 'raise') {
      // a street's first bet as a share of the pot; later raises by the amount raised to
      const first = x.street > 0 && !G.history.some(y => y !== x && y.street === x.street && y.kind === 'raise' && G.history.indexOf(y) < G.history.indexOf(x));
      const before = (x.pot || 0) - x.added, size = first && before > 0 ? ` (${Math.round(100 * x.added / before)}% pot)` : '';
      t = `${x.allIn ? 'all-in' : first ? 'bets' : 'raises to'} ${bb(x.to)}bb${size}`;
    } else t = x.kind === 'call' ? `calls ${bb(x.added)}bb` : x.kind;
    out.push(`${who} (${p.pos}) ${t}`);
  }
  return out.join('; ');
}
/* Postflop bets of a quarter pot or less keep weak hands in the opponent's range */
function smallBets(G) {
  const xs = G.history.filter((x, j) => x.street > 0 && x.kind === 'raise' && !x.allIn && x.pot && x.pot - x.added > 0 && x.added / (x.pot - x.added) <= 0.25
    && !G.history.some((y, i) => i !== j && y.street === x.street && y.kind === 'raise')); // the street's only bet, never raised
  return xs.length ? `${xs.length} postflop bet${xs.length > 1 ? 's were' : ' was'} a quarter pot or less, which lets weak hands continue cheaply` : null;
}

/* ---------- opponent styles ---------- */
const TEND = { open: 'opens', threeB: '3-bets', call: 'calls', jam: 'jams', bluff: 'bluffs', cont: 'continues after the flop', raiseV: 'raises for value', size: 'bet size' };
function tendencies(T, st) {
  const keys = st === 0 ? ['open', 'threeB', 'call', 'jam'] : ['bluff', 'cont', 'call', 'raiseV'];
  return keys.filter(k => T[k] != null && Math.abs(T[k] - 1) >= 0.15).sort((a, b) => Math.abs(Math.log(T[b])) - Math.abs(Math.log(T[a]))).slice(0, 3)
    .map(k => `${TEND[k]} ${T[k] > 1 ? Math.round((T[k] - 1) * 100) + '% more' : Math.round((1 - T[k]) * 100) + '% less'} than a balanced player`);
}

/* ---------- the feature set ---------- */
function coachFeatures(G, h, E, d, o) {
  o = o || {};
  const p = G.players[h], hero = p.hand, st = G.street, board = G.board.slice(0, st ? st + 2 : 0);
  const live = G.players.filter(q => q.i !== h && !q.folded);
  const hide = !!o.hideTypes;
  const exploit = !hide && !!(E.res && E.res.act) && live.some(q => q.type && q.type !== 'reg');
  const icm = !!G.prizes && E.BF > 1.05;
  const arch = icm ? 'icm' : st === 0 ? 'preflop' : E.toCall > 0 ? 'facing' : 'checked';
  const v = primaryOpp(G, h), V = v >= 0 ? G.players[v] : null;
  // exploit mode: the main opponent has a style with tendencies worth naming; otherwise the real-style EVs are framed
  // as the table's (a regular in the pot with a styled player behind)
  // unopened preflop: nobody has entered the pot yet, so no opponent range says anything beyond a random hand
  const unopened = st === 0 && !G.history.some(x => x.i !== h && (x.kind === 'raise' || x.kind === 'call'));
  const tend = exploit && !unopened && V && V.type && V.type !== 'reg' ? tendencies(PT.TYPES[V.type] || {}, st) : [];
  const mode = exploit && tend.length ? 'exploit' : 'gto';
  const stackOf = q => `${r1((q.folded ? q.stack : q.stack + q.committed) / BB)}bb${q.stack === 0 && !q.folded ? ' (all-in)' : ''}`; // a folded player's chips in the pot are gone
  const ip = live.length > 0 && live.every(q => G.postOrd.indexOf(q.i) < G.postOrd.indexOf(h));
  const canCall = E.opts.some(x => x.kind === 'call'); // an unopened seat preflop owes the blind but may have no call option
  const potBB = E.pot / BB, callBB = E.toCall / BB, eff = PT.effStack(G, h); // bb, counting this street's chips in (stack + committed)
  const behind = Math.max(0, eff - p.committed / BB - callBB); // what the hero still has behind after calling
  const cf = {
    mode, arch, street: st, level: null,
    spot: {
      fmt: d.facts && d.facts.fmt ? d.facts.fmt : G.prizes ? 'Tournament (ICM)' : G.cfg.format === 'mtt' ? 'Tournament' : 'Cash game', n: G.n, ante: !!G.cfg.ante, effBB: r1(eff), potBB: r1(potBB), callBB: r1(callBB),
      sprAfter: st < 3 && potBB + callBB > 0 && behind > 0 ? r1(behind / (potBB + callBB)) : 0, // a river call goes to showdown
      board: board.map(card).join(' '), heroPos: p.pos, cards: hero.map(card).join(' '),
      ip, ipText: st === 3 ? null : ip ? 'Hero acts last after the flop (in position)' : 'Hero acts first after the flop (out of position)',
      line: lineText(G, h), smallBets: smallBets(G), nWay: live.length + 1
    },
    eqPct: pct(d.eq), eqActPct: exploit && d.eqAct != null ? pct(d.eqAct) : null,
    needPct: callBB > 0 && canCall ? pct(d.need) : null, rawOddsPct: callBB > 0 && canCall ? pct(callBB / (potBB + callBB)) : null,
    mdfPct: !icm && st === 3 && callBB > 0 && live.length === 1 && p.committed === 0 ? pct(1 - callBB / potBB) : null,
    table: exploit && mode !== 'exploit' // real-style EVs present, but framed against the table
  };
  cf.unopened = unopened;
  if (cf.unopened) cf.spot.behind = G.players.filter(q => q.i !== h && !q.folded).length;
  // villain
  if (V && !cf.unopened) {
    const w = G.trk.base[v], wa = exploit && G.trk.act[v] ? G.trk.act[v] : null;
    cf.villain = { name: V.name, pos: V.pos, style: hide ? null : (PT.TYPES[V.type] || PT.TYPES.reg).label, stack: stackOf(V) };
    if (st === 0) {
      cf.villain.range = preRange(w, hero);
      if (wa) { const ra = preRange(wa, hero); if (ra) cf.villain.widthActPct = ra.widthPct; }
      cf.blockers = [preBlock(w, hero)].filter(Boolean);
    } else {
      const R = postRange(w, hero, board, st);
      cf.villain.range = R ? { buckets: R.buckets } : null;
      const tx = texture(board);
      cf.board = { texture: tx ? tx.text : '', last: lastCardEffect(w, hero, board), outs: st < 3 ? outs(hero, board, w) : null };
      // two cards remove about 8% of any range: worth a line only when they remove value and bluffs unevenly
      cf.blockers = [flushBlocker(hero, board, tx), flushDraw(hero, board) ? 'hero has ' + flushDraw(hero, board) : null, R && R.block && Math.abs(R.block.valuePct - R.block.bluffPct) >= 8 ? `your cards remove ${R.block.valuePct}% of their made hands that beat you but ${R.block.bluffPct}% of their ${st === 3 ? 'air' : 'draws and air'}` : null].filter(Boolean);
    }
    if (tend.length) cf.villain.tend = tend;
  }
  // key options: best, the hero's choice, the tempting runner-up, and the best against the real styles
  const rows = E.res.base, act = exploit ? E.res.act : null;
  const okI = E.opts.map((x, i) => i).filter(i => !E.opts[i].custom || i === d.idx);
  const best = d.best, chosen = d.idx;
  const rest = okI.filter(i => i !== best && i !== chosen).sort((a, b) => rows[b].ev - rows[a].ev);
  let ru = rest.length ? rest[0] : -1;
  if (ru >= 0 && rest.length > 1 && E.opts[ru].kind === E.opts[best].kind && rows[ru].ev - rows[rest[1]].ev < 0.05 && E.opts[rest[1]].kind !== E.opts[best].kind) ru = rest[1];
  let actBest = -1;
  if (act) { actBest = okI.reduce((m, i) => (m < 0 || act[i].ev > act[m].ev ? i : m), -1); }
  const one = (i, role) => {
    const ox = E.opts[i], r = rows[i], x = { role, label: ox.label, ev: +r.ev.toFixed(2) };
    if (act) x.evAct = +act[i].ev.toFixed(2);
    if (r.freq != null && d.solve && d.solve.m !== 'Lookahead') x.freqPct = pct(r.freq);
    if (ox.kind === 'raise' && ox.to) {
      const risk = Math.max(0, Math.min(Math.min(ox.to, p.committed + p.stack), Math.round(eff * BB)) - p.committed); // ox.to and eff both count this street's chips in; chips nobody can call come back
      x.riskBB = r1(risk / BB);
      if (!icm) x.breakevenFoldPct = pct(risk / (risk + E.pot)); // chip terms: wrong under a bubble factor
      if (r.pAllFold != null) x.foldPct = pct(r.pAllFold);
      if (r.share != null && (r.pAllFold || 0) < 0.999 && (r.share > 0 || r.pAllFold != null)) x.eqWhenCalledPct = pct(r.share);
      if (x.foldPct >= 100) delete x.eqWhenCalledPct;
    }
    return x;
  };
  cf.opts = okI.map(i => ({ label: E.opts[i].label, ev: +rows[i].ev.toFixed(2), evAct: act ? +act[i].ev.toFixed(2) : null }));
  cf.key = [one(best, 'best')];
  if (chosen !== best) cf.key.push(one(chosen, 'chosen'));
  if (ru >= 0) cf.key.push(one(ru, 'runnerUp'));
  const exGain = act && actBest >= 0 && actBest !== best ? act[actBest].ev - act[best].ev : 0;
  if (exGain >= 0.1) {
    const k = cf.key.find(x => x.label === E.opts[actBest].label);
    if (k) Object.assign(k, { exploitBest: true, gain: +exGain.toFixed(2) });
    else cf.key.push(Object.assign(one(actBest, 'exploitBest'), { gain: +exGain.toFixed(2) }));
  }
  cf.verdict = { label: { best: 'Best line', inacc: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder' }[d.v] || d.v, lossBB: +d.loss.toFixed(2),
    exploit: exGain >= 0.15 && chosen === actBest }; // the app credits a choice that is best against the real styles
  cf.method = d.solve ? d.solve.m : 'Lookahead';
  // the hero's whole range from the solve (Ranges tab), where the solve gives it
  if (d.hs && d.hs.k) {
    const S0 = d.hs, k = S0.k, tot = new Float64Array(k); let all = 0;
    for (let c = 0; c < 169; c++) { const m = S0.m[c]; if (!(m > 0)) continue; all += m; for (let a = 0; a < k; a++) tot[a] += m * S0.g[a * 169 + c]; }
    if (all > 0) {
      cf.heroRange = { mix: S0.labels.map((l, a) => ({ label: l, pct: Math.round(100 * tot[a] / all) })).filter(x => x.pct >= 1) };
      cf.heroRange.agg = S0.labels.map((l, a) => ({ l, a })).filter(t => /^(Bet|Raise|All-in)/.test(t.l) && tot[t.a] / all >= 0.03).slice(0, 3).map(t => {
        const cs = []; for (let c = 0; c < 169; c++) if (S0.m[c] > 0 && S0.g[t.a * 169 + c] >= 0.5) cs.push([c, S0.g[t.a * 169 + c] + 1e-3 * S0.m[c]]); // hands it plays this way most of the time
        return { label: t.l, ex: cs.sort((x, y) => y[1] - x[1]).slice(0, 5).filter(x => x[1] > 0).map(x => PT.className(x[0])) };
      });
    }
  }
  // ICM
  if (icm) {
    // chip EV of a call from raw equity holds only when the call closes the action all-in heads-up
    const chipCall = callBB > 0 && live.length === 1 && (behind < 0.05 || V && V.stack === 0) ? r1(d.eq * (potBB + callBB) - callBB) : null;
    cf.icm = {
      left: G.n, paid: G.prizes.filter(x => x > 0).length, bf: +E.BF.toFixed(2),
      stacks: G.players.map(q => `${q.i === h ? 'Hero' : q.name} ${stackOf(q)}${q.folded ? ' (folded)' : ''}`).join(', '),
      covers: V ? V.stack + V.committed >= p.stack + p.committed : false, chipCallEV: chipCall
    };
  }
  return cf;
}

/* ---------- the prompt ---------- */
const WORDS = { beginner: '100 to 145', intermediate: '135 to 185', advanced: '160 to 220' };
const LENS = {
  facing: {
    beginner: '**What you beat:** in plain words, compare the hands they bet with that beat you to the ones you beat, say whether your outs are clean, and how acting first or last changes the next streets.',
    intermediate: '**Range and realization:** use their range buckets, your outs, position and blockers to explain why your equity is worth more or less than it looks, and why the runner-up option fails.',
    advanced: '**Mechanism:** analyse card removal on their value-to-bluff ratio, clean versus dirty outs, realization in or out of position over the next streets{MDF}, and what the runner-up gives up.'
  },
  checked: {
    beginner: '**What happens if you bet:** compare how your hand does against everything they hold with how it does against the hands that would call a bet, or say why a bluff can or cannot fold out enough.',
    intermediate: '**Equity when called:** contrast your equity against their whole range with your equity against the hands that continue, or their fold rate against the break-even fold rate, and explain exactly why the runner-up size loses.',
    advanced: '**Mechanism:** equity when called versus sizing (polar or linear), card removal on their continuing range, and why the runner-up size leaks value.'
  },
  preflop: {
    beginner: '**Hand strength and position:** explain how wide their range is from that seat, whether you act first or last after the flop, and one core idea (taking away free cards, domination, or short-stack fold equity).',
    intermediate: '**Range, blockers and stack depth:** connect their range width and make-up, your card removal, position and playability after the flop, and why the runner-up (for example a small raise at an awkward stack depth, or a flat call) loses.',
    advanced: '**Mechanism:** card removal against their continuing range, stack-to-pot commitment and realization of the runner-up line{BE}{FOLD}.'
  },
  icm: {
    beginner: '**Survival versus chips:** contrast the normal chip price with the tournament price using the stacks at the table (who covers you, who is short) and say in plain words what the bubble factor means.',
    intermediate: '**Chip EV versus ICM:** contrast the raw chip pot odds and chip EV with the bubble-factor price, using the payouts and stacks, and say whether the chip-EV play still holds or fails here.',
    advanced: '**Mechanism:** the gap between chip EV and prize equity (bubble factor, raw versus ICM equity needed), what drives it in this stack distribution, and how it compresses calling and jamming ranges.'
  }
};
/* Lenses for solved spots, whose rows carry no fold or equity-when-called split */
const LENS_NOSPLIT = {
  checked: {
    intermediate: '**Why this size:** use their range buckets to say which hands fold to a bet and which continue, compare that with your equity against their whole range, and explain why the runner-up size loses.',
    advanced: '**Mechanism:** sizing (polar or linear) against how their range buckets split into folds and continues, card removal on their continuing range, and why the runner-up size leaks value.'
  },
  preflop: { advanced: '**Mechanism:** card removal against their continuing range, stack-to-pot commitment and realization of the runner-up line{BE}.' }
};
/* GTO view of the facts: every opponent style and real-style number taken out (the style toggle, read at prompt time) */
function gtoView(cf) {
  const c = JSON.parse(JSON.stringify(cf));
  c.mode = 'gto'; c.table = false; c.eqActPct = null; c.verdict.exploit = false;
  if (c.villain) { c.villain.style = null; delete c.villain.tend; delete c.villain.widthActPct; }
  c.opts.forEach(x => { x.evAct = null; });
  c.key = c.key.filter(x => x.role !== 'exploitBest').map(x => { delete x.evAct; delete x.gain; delete x.exploitBest; return x; });
  return c;
}
/* River spots facing a bet: no outs and no later streets */
const LENS_RIVER = {
  beginner: '**What you beat:** in plain words, compare the hands they bet with that beat you to the ones you beat, and what the price asks you to win.',
  intermediate: '**Range at showdown:** use their range buckets and blockers against the price to explain why calling, folding or raising wins or loses here, and why the runner-up option fails.',
  advanced: '**Mechanism:** their value-to-bluff ratio after card removal against the price{MDF}, which of your bluff-catchers fare best, and what the runner-up gives up.'
};
/* Unopened pots preflop: nobody has shown a range yet */
const LENS_OPEN = {
  beginner: '**Opening from this seat:** say how many players are left to act behind, whether you will act first or last after the flop, and why this hand is or is not worth playing from here.',
  intermediate: '**Seat, stack and playability:** connect the number of players left behind, position after the flop, stack depth and how well this hand plays, and why the runner-up (for example a limp or a different size) loses.',
  advanced: '**Mechanism:** how the players behind and position shape the opening range, stack-to-pot after a call or 3-bet{BE}.'
};
/* ICM spots with nothing to call (opens, checked to): no pot odds to contrast */
const LENS_ICM_OPEN = {
  beginner: '**Survival versus chips:** using the stacks at the table (who covers you, who is short) and the bubble factor, explain in plain words why risking chips costs more than it wins here, or why this play is still worth it.',
  intermediate: '**ICM pressure:** use the stacks, who covers whom and the bubble factor to explain how the tournament payouts change which hands can open or bet here, and how that shows in the EVs.',
  advanced: '**Mechanism:** risk premium from the bubble factor and this stack distribution, who can apply pressure to whom, and how that reshapes the opening or betting range.'
};
function optLine(x, cf, label) {
  const bits = [`${label || x.label}: ${x.ev >= 0 ? '+' : ''}${x.ev}bb${x.evAct != null ? ` (${x.evAct >= 0 ? '+' : ''}${x.evAct}bb ${cf.mode === 'exploit' && cf.villain && cf.villain.style ? 'vs this ' + cf.villain.style.toLowerCase() : 'vs the real styles at the table'})` : ''}`];
  if (x.freqPct != null) bits.push(`solver plays it ${x.freqPct}% with this hand`);
  if (x.riskBB != null) bits.push(`risks ${x.riskBB}bb${x.breakevenFoldPct != null ? `, needs ${x.breakevenFoldPct}% folds to break even as a pure bluff` : ''}`);
  if (x.foldPct != null) bits.push(`they fold ${x.foldPct}%${x.eqWhenCalledPct != null ? `, hero equity when they continue ${x.eqWhenCalledPct}%` : ''}`);
  return bits.join('; ');
}
function factsBlock(cf) {
  const s = cf.spot, L = [];
  L.push(`Spot: ${s.fmt}, ${s.n}-handed${s.ante ? ', big-blind ante' : ''}, ${s.effBB}bb effective. ${STREET[cf.street]}${s.board ? ' ' + s.board : ''}. Pot ${s.potBB}bb${s.callBB > 0 ? `, ${s.callBB}bb to call` : ', no bet to face'}${s.sprAfter ? `, stack-to-pot after this ${s.sprAfter}` : ''}.`);
  L.push(`Hero: ${s.heroPos} with ${s.cards}.${s.ipText ? ' ' + s.ipText + '.' : ''}${s.nWay > 2 ? ` ${s.nWay}-way pot.` : ''}`);
  L.push(`Line: ${s.line || 'no action yet'}.${s.smallBets ? ' Note: ' + s.smallBets + '.' : ''}`);
  if (cf.icm) L.push(`ICM: ${cf.icm.left} players left, ${cf.icm.paid} paid. Stacks: ${cf.icm.stacks}. ${cf.villain ? `${cf.villain.name} ${cf.icm.covers ? 'covers' : 'does not cover'} Hero. ` : ''}Bubble factor ${cf.icm.bf}.${cf.rawOddsPct != null ? ` Raw chip pot odds ${cf.rawOddsPct}%, equity needed under ICM ${cf.needPct}%.` : ''}${cf.icm.chipCallEV != null ? ` In chips alone the call would be worth ${cf.icm.chipCallEV >= 0 ? '+' : ''}${cf.icm.chipCallEV}bb.` : ''}`);
  const V = cf.villain;
  if (cf.unopened) L.push(`Nobody has entered the pot yet; ${s.behind} player${s.behind === 1 ? '' : 's'} left to act behind Hero.`);
  if (V) {
    L.push(`Opponent: ${V.name} (${V.pos}${V.style ? ', ' + V.style : ''}, ${V.stack}).${V.tend && V.tend.length ? ' Tendencies: ' + V.tend.join('; ') + '.' : ''}`);
    const R = V.range;
    if (R && cf.street === 0) L.push(`Their range here: about ${R.widthPct}% of hands${V.widthActPct != null ? ` (${V.widthActPct}% for this player's real style)` : ''}: ${R.buckets.map(b => `${b.name} ${b.pct}% (e.g. ${b.ex.join(', ')})`).join('; ')}.`);
    else if (R) L.push(`Their range against your hand: ${R.buckets.map(b => `${b.name} ${b.pct}%${b.by ? ' [' + b.by.join(', ') + ']' : ''} (e.g. ${b.ex.join(', ')})`).join('; ')}.`);
  }
  L.push(`Hero equity against ${s.nWay > 2 ? 'all their ranges together' : 'their whole range'}: ${cf.eqPct}%${cf.eqActPct != null ? ` (${cf.eqActPct}% against their real ${cf.mode === 'exploit' && s.nWay <= 2 ? 'style' : 'styles'})` : ''}.${cf.needPct != null && !cf.icm ? ` Equity needed to call: ${cf.needPct}%.` : ''}${cf.mdfPct != null ? ` Minimum defence frequency: ${cf.mdfPct}%.` : ''}`);
  if (cf.board) {
    const b = cf.board, bits = [];
    if (b.texture) bits.push(`board ${b.texture}`);
    if (b.last) bits.push(`the ${b.last.card} gave ${b.last.pct}% of their range a straight or better (e.g. ${b.last.ex.join(', ')})`);
    if (b.outs) bits.push(`outs: ${b.outs.clean.length} clean${b.outs.clean.length ? ' (' + b.outs.clean.join(' ') + ')' : ''}${b.outs.dirty.length ? `, ${b.outs.dirty.length} dirty (${b.outs.dirty.slice(0, 4).join(', ')})` : ''}`);
    if (bits.length) L.push(`Board: ${bits.join('; ')}.`);
  }
  if (cf.blockers && cf.blockers.length) L.push(`Blockers: ${cf.blockers.join('; ')}.`);
  L.push(`All options, EV in bb vs balanced opponents${cf.opts.some(x => x.evAct != null) ? ' (in brackets: vs their real styles)' : ''}, fold = 0: ${cf.opts.map(x => `${x.label} ${x.ev >= 0 ? '+' : ''}${x.ev}${x.evAct != null ? ` (${x.evAct >= 0 ? '+' : ''}${x.evAct})` : ''}`).join('; ')}.`);
  const nm = { best: 'Best', chosen: `Hero's choice (${cf.verdict.exploit ? `${cf.verdict.label} by balanced EV, lost ${cf.verdict.lossBB}bb, but the best play against their real styles, so credited as an exploit` : `${cf.verdict.label}, lost ${cf.verdict.lossBB}bb`})`, runnerUp: 'Runner-up', exploitBest: 'Best against their real styles' };
  if (!cf.key.some(x => x.role === 'chosen')) L.push(`Hero's choice: ${cf.key[0].label} (${cf.verdict.label}, lost ${cf.verdict.lossBB}bb): the hero played the best line.`);
  L.push('Key options:');
  for (const x of cf.key) L.push(`- ${nm[x.role]}: ${optLine(x, cf)}${x.gain != null ? `; ${x.exploitBest ? 'also the best against their real styles, ' : ''}+${x.gain}bb over the balanced best there` : ''}`);
  if (cf.heroRange) L.push(`Solver's whole range (${cf.method}): ${cf.heroRange.mix.map(x => `${x.label} ${x.pct}%`).join(', ')}.${cf.heroRange.agg.length ? ' ' + cf.heroRange.agg.map(a => `${a.label} mostly with ${a.ex.join(', ')}`).join('; ') + '.' : ''}`);
  return L.join('\n');
}
function coachPrompt(cf, level, o) {
  if (o && o.hideTypes) cf = gtoView(cf);
  const lvl = WORDS[level] ? level : 'intermediate', LV = lvl.toUpperCase();
  const split = cf.key.some(x => x.foldPct != null), ns = !split && LENS_NOSPLIT[cf.arch] && LENS_NOSPLIT[cf.arch][lvl];
  const ru = cf.key.find(x => x.role === 'runnerUp'), ex = cf.mode === 'exploit';
  const lens = (cf.arch === 'icm' && (cf.unopened || !(cf.spot.callBB > 0)) ? LENS_ICM_OPEN[lvl] : cf.unopened && cf.arch === 'preflop' ? LENS_OPEN[lvl] : cf.arch === 'facing' && cf.street === 3 ? LENS_RIVER[lvl] : ns || LENS[cf.arch][lvl])
    .replace('{MDF}', cf.mdfPct != null ? ', the minimum defence frequency against this bet' : '')
    .replace('{FOLD}', cf.key.some(x => x.foldPct != null) && cf.key.some(x => x.breakevenFoldPct != null) ? ', against how often they fold' : '').replace('{BE}', cf.key.some(x => x.breakevenFoldPct != null) ? ', and the fold rate a raise needs to break even' : '');
  const best = cf.key[0], chose = cf.key.find(x => x.role === 'chosen');
  const cmp = !ru ? ' There is no runner-up option here: where this asks about one, compare the best play with the alternative instead.'
    : `${lvl !== 'beginner' ? ` Compare ${chose ? 'the best play, the hero\'s choice and the runner-up' : 'the best play with the runner-up'} (${ru.label}) with the numbers given.` : ''}${Math.abs(best.ev - ru.ev) < 0.05 ? ' The runner-up is worth about the same (a mixed spot): say so rather than calling it a loser.' : ''}`;
  const first = lvl === 'advanced' ? '**Verdict and range:** judge the choice, and place this hand within the solver\'s whole range where it is given.' : '**Verdict:** say what was best and what the choice cost, in one or two sentences.';
  const third = ex
    ? `**${lvl === 'beginner' ? 'Against this player' : 'Exploit and takeaway'}:** start from the balanced play, name this player's leak from the tendencies given, say how it ${cf.key.some(x => x.role === 'exploitBest' || x.exploitBest) ? 'changes the best play' : 'reinforces the play or changes what to do next'}, and end with one rule they can reuse.`
    : cf.table ? `**${lvl === 'beginner' ? 'Against these players' : 'Exploit and takeaway'}:** start from the balanced play, say how the real styles at the table (the EVs in brackets) change it or not, and end with one rule they can reuse.`
    : `**${lvl === 'advanced' ? (cf.street < 3 ? 'Equilibrium and next street' : 'Equilibrium') : 'Takeaway'}:** ${lvl === 'advanced' ? `explain how this line protects the range${cf.street < 3 && !(cf.spot.callBB > 0 && cf.spot.sprAfter === 0) ? ' and what comes next' : ''}, then ` : ''}give one concrete rule for similar spots (never "follow the engine").`;
  return [
    `Explain this ${STREET[cf.street].toLowerCase()} decision to a${lvl === 'intermediate' || lvl === 'advanced' ? 'n' : ''} ${LV} player in ${WORDS[lvl]} words, as exactly three short paragraphs that start with these bold labels:`,
    first,
    lens + cmp,
    third,
    lvl === 'beginner' ? 'Use plain words; define the one key term you use. No other headings, no lists.' : lvl === 'advanced' ? 'Skip basic pot-odds arithmetic. No other headings, no lists.' : 'No other headings, no lists.',
    'Use only these facts and numbers; do not invent statistics, ranges or frequencies.',
    '',
    factsBlock(cf)
  ].join('\n');
}
/* Safe coach text for the page: escaped, then **bold** and `code`, paragraphs from blank lines */
function coachHTML(text) {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return esc(text || '').split(/\n\s*\n/).map(p => p.trim()).filter(Boolean)
    .map(p => '<p>' + p.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\n/g, '<br>') + '</p>').join('');
}

Object.assign(PT, { coachFeatures, coachPrompt, coachHTML, COACH_SYSTEM, coachParts: { preRange, postRange, texture, outs, flushBlocker, preBlock, lastCardEffect, tendencies, primaryOpp } });
})(typeof window !== 'undefined' ? window : globalThis);
