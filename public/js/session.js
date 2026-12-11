/* Session: builds hands for "pick a spot", "random spots" and "natural play", and steps the action. */
(function (G) {
'use strict';
const PT = G.PT, BB = 100;
const NAMES = ['Mara', 'Theo', 'Ines', 'Kofi', 'Sana', 'Rhys', 'Yuki', 'Bram', 'Lena', 'Omar', 'Pia', 'Dov', 'Ana', 'Jun', 'Elif', 'Cass'];
const TYPE_MIX = [['reg', 0.45], ['station', 0.2], ['nit', 0.2], ['maniac', 0.15]];
function randType(mix) {
  if (mix && mix !== 'mix') return mix;
  let r = PT.rnd(); for (const [t, w] of TYPE_MIX) { r -= w; if (r <= 0) return t; } return 'reg';
}
function shuffled(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = PT.rint(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function tableN(o) {
  if (o.format === 'mtt' && o.stage === 'bubble') return o.tableSize >= 9 ? 4 : o.tableSize >= 6 ? 3 : 2;
  return o.tableSize;
}
function prizesFor(o, n) {
  if (o.format !== 'mtt' || o.stage === 'chip') return null;
  if (o.stage === 'bubble') return n === 4 ? PT.PRIZES.bubble4 : n === 3 ? PT.PRIZES.bubble3 : null;
  if (n === 9) return PT.PRIZES.final9; if (n === 6) return PT.PRIZES.final6; if (n === 2) return PT.PRIZES.hu;
  return n === 4 ? PT.PRIZES.bubble4 : PT.PRIZES.bubble3;
}
function mttStack(stage) {
  const avg = stage === 'bubble' ? 14 : stage === 'final' ? 24 : 45;
  const g = Math.sqrt(-2 * Math.log(PT.rnd() + 1e-9)) * Math.cos(2 * Math.PI * PT.rnd());
  return Math.round(Math.max(3, Math.min(150, avg * Math.exp(0.5 * g))) * 10) / 10;
}
function sitAllowed(id, o) {
  if (id === 'pushfold') return o.format === 'mtt' || (o.heroStack && o.heroStack <= 15);
  return true;
}
/* Build a hand from picker/random options. Returns {G, meta}. */
function setupSpot(o) {
  const n = tableN(o), prizes = prizesFor(o, n), ante = o.format === 'mtt' && o.ante !== false;
  // situation
  let ids = PT.SIT.map(s => s.id).filter(id => sitAllowed(id, o) && PT.sitOptions(id, n).length);
  let sit = o.sit && o.sit !== 'any' && ids.includes(o.sit) ? o.sit : null;
  let opts;
  const posFilter = x => !o.heroPos || o.heroPos === 'any' || PT.POS[n][x.h] === o.heroPos;
  if (sit) { opts = PT.sitOptions(sit, n).filter(posFilter); if (!opts.length) opts = PT.sitOptions(sit, n); }
  else {
    const pool = ids.filter(id => PT.sitOptions(id, n).some(posFilter));
    let tot = 0; for (const id of pool) tot += PT.SIT_WEIGHT[id] || 1;
    let r = PT.rnd() * tot; sit = pool[0];
    for (const id of pool) { r -= PT.SIT_WEIGHT[id] || 1; if (r <= 0) { sit = id; break; } }
    opts = PT.sitOptions(sit, n).filter(posFilter);
    if (!opts.length) opts = PT.sitOptions(sit, n);
  }
  const pick = PT.pick(opts);
  const script = PT.buildScript(sit, pick, n);
  // stacks
  const depth = o.depth || 100;
  const stacks = [];
  for (let i = 0; i < n; i++) stacks.push(o.format === 'mtt' ? mttStack(o.stage) : depth);
  if (o.format === 'mtt') {
    if (o.heroStack) stacks[pick.h] = o.heroStack;
    if (sit === 'pushfold' && (!o.heroStack || o.heroStack > 15)) stacks[pick.h] = 4 + PT.rint(11);
    if (sit === 'vsJam') { stacks[pick.v] = 5 + PT.rint(10); if (stacks[pick.h] < stacks[pick.v]) stacks[pick.h] = stacks[pick.v] + 5 + PT.rint(20); }
    const deep = ['vs3bet', 'vs4bet', 'threeBetPot', 'squeeze'].includes(sit) ? 30 : PT.SIT.find(s => s.id === sit).street > 0 ? 18 : 0;
    if (deep) for (const j of [pick.h, pick.v, pick.v2]) if (j !== undefined && stacks[j] < deep) stacks[j] = deep + PT.rint(25);
  } else {
    if (o.heroStack) stacks[pick.h] = o.heroStack;
    if (sit === 'pushfold') stacks[pick.h] = Math.min(stacks[pick.h], 4 + PT.rint(11));
    if (sit === 'vsJam') stacks[pick.v] = Math.min(stacks[pick.v], 6 + PT.rint(12));
  }
  const names = shuffled(NAMES);
  const seats = [];
  for (let i = 0; i < n; i++) {
    const isHero = i === pick.h;
    seats.push({ name: isHero ? 'You' : names[i], type: isHero ? 'hero' : randType(o.villainType), stack: Math.round(stacks[i] * BB) });
  }
  const cfg = { format: o.format, stage: o.stage, ante, prizes, script, heroCards: o.heroCards || null, board: o.board || null, rake: o.format === 'cash' ? o.rake || null : null };
  const Gm = PT.createHand(cfg, seats);
  Gm.meta = { sit, sitLabel: PT.SIT.find(s => s.id === sit).label, pick, mode: o.mode, opts: o };
  return Gm;
}
/* Natural play: persistent table, button moves each hand. */
function newTable(o) {
  const n = o.format === 'mtt' && o.stage === 'bubble' ? tableN(o) : o.tableSize;
  const names = shuffled(NAMES), seats = [];
  for (let s = 0; s < n; s++) seats.push(s === 0 ? { name: 'You', type: 'hero' } : { name: names[s], type: randType(o.villainType) });
  return { o, n, seats, button: PT.rint(n), hands: 0 };
}
function setupNatural(T) {
  const o = T.o, n = T.n, prizes = prizesFor(o, n), ante = o.format === 'mtt' && o.ante !== false;
  T.button = (T.button + 1) % n; T.hands++;
  // preflop order: UTG (button+3) ... BB; for HU: button(SB), BB
  const first = n === 2 ? T.button : (T.button + 3) % n;
  const seats = [];
  for (let k = 0; k < n; k++) {
    const s = T.seats[(first + k) % n];
    let stack = o.format === 'mtt' ? mttStack(o.stage) : (o.depth || 100);
    if (s.type === 'hero' && o.heroStack) stack = o.heroStack;
    seats.push({ name: s.name, type: s.type, stack: Math.round(stack * BB), seat: (first + k) % n });
  }
  const cfg = { format: o.format, stage: o.stage, ante, prizes, script: null, heroCards: o.heroCards || null, board: o.board || null, rake: o.format === 'cash' ? o.rake || null : null };
  const Gm = PT.createHand(cfg, seats);
  Gm.meta = { sit: null, sitLabel: 'Natural deal', mode: 'natural', opts: o };
  return Gm;
}
/* The next action for the current actor, or null when the hero must decide (live). */
function stepAction(Gm) {
  const i = Gm.toAct;
  if (i < 0 || Gm.over) return null;
  const s = PT.scriptedAction(Gm, i);
  if (s) return Object.assign({ i }, s);
  if (Gm.players[i].isHero) return null;
  if (!Gm.dealt) PT.dealHoles(Gm);
  return Object.assign({ i }, PT.botDecide(Gm, i));
}
Object.assign(PT, { setupSpot, newTable, setupNatural, stepAction, randType, TYPE_MIX });
})(typeof window !== 'undefined' ? window : globalThis);
