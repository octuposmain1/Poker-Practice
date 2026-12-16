/* Real-world bot pools: curated tables built on the four bot styles, with stakes, rake and a seat mix.
   Pure data and logic on PT.POOLS (no DOM). runs.js createRun seats a run whose cfg.pool names a pool with
   seatTypes (once, when the run is made: hand play draws nothing more); everything else reads the definitions.
   Rake is { pct (share), cap (big blinds) } as in the app; usd is dollars per big blind for the chips display. */
(function (root) {
'use strict';
const PT = root.PT;
const LIST = [
  { id: 'home', name: 'Home Game', blurb: 'Loose and splashy: lots of calling and wild raises, no rake.', kind: 'cash', size: 6, depth: 100, hands: 20, rake: null, stakes: '$0.50/$1', usd: 1,
    mix: { station: 0.45, maniac: 0.3, nit: 0.15, reg: 0.1 } },
  { id: 'casino12', name: 'Casino $1/$2', blurb: 'Live 9-handed: passive callers and tight old-timers, a big live rake.', kind: 'cash', size: 9, depth: 100, hands: 20, rake: { pct: 0.1, cap: 3 }, stakes: '$1/$2', usd: 2,
    mix: { station: 0.45, nit: 0.3, maniac: 0.15, reg: 0.1 } },
  { id: 'nl25', name: '25NL Regs', blurb: 'Online 6-max full of solid regulars: few mistakes to punish.', kind: 'cash', size: 6, depth: 100, hands: 20, rake: { pct: 0.05, cap: 3 }, stakes: '$0.10/$0.25', usd: 0.25,
    mix: { reg: 0.65, nit: 0.15, maniac: 0.1, station: 0.1 } },
  { id: 'mtt_bubble', name: 'MTT Bubble', blurb: '9-player turbo to the money: three paid, so the bubble comes at four left.', kind: 'sng', size: 9, struct: 'turbo',
    mix: { reg: 0.4, nit: 0.3, maniac: 0.2, station: 0.1 } }
];
const BY = Object.fromEntries(LIST.map(p => [p.id, p]));
const get = id => typeof id === 'string' && Object.prototype.hasOwnProperty.call(BY, id) ? BY[id] : null;

/* The run config a pool starts: rated, exam off, opp 'mix' (valid in OPP for older readers) */
function runCfg(id) {
  const p = get(id); if (!p) return null;
  const c = { kind: p.kind, size: p.size, opp: 'mix', exam: false, rated: true, pool: p.id };
  if (p.kind === 'cash') Object.assign(c, { depth: p.depth, hands: p.hands, rake: p.rake ? Object.assign({}, p.rake) : null });
  else c.struct = p.struct;
  return c;
}
/* Seat styles for n opponents: largest-remainder counts from the weights (every table matches the pool), in a random
   order (PT.rnd, at run creation only) */
function seatTypes(id, n) {
  const p = get(id); if (!p || !(n > 0)) return [];
  const ent = Object.entries(p.mix), raw = ent.map(([t, w]) => w * n), cnt = raw.map(Math.floor);
  let left = n - cnt.reduce((a, b) => a + b, 0);
  const ord = raw.map((x, i) => [x - cnt[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0; k++, left--) cnt[ord[k % ord.length][1]]++;
  const out = [];
  ent.forEach(([t], i) => { for (let k = 0; k < cnt[i]; k++) out.push(t); });
  for (let i = out.length - 1; i > 0; i--) { const j = PT.rint(i + 1); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}
/* Dollars per big blind for a cash run's chips display (custom runs: $1/$2) */
const usdOf = run => { const p = run && run.cfg ? get(run.cfg.pool) : null; return p && p.usd ? p.usd : 2; };
/* Results by pool (and 'custom'): runs, hands, decisions, EV lost, net (cash), in the money (tournaments) and the
   exploit (!!) moves in the pool's hands still saved */
function summary(runs, hands) {
  const rows = new Map(), key = r => get(r.cfg && r.cfg.pool) ? r.cfg.pool : 'custom', byRun = new Map();
  for (const r of runs || []) {
    if (!r || !r.cfg) continue;
    const k = key(r);
    const x = rows.get(k) || { id: k, name: k === 'custom' ? 'Custom' : BY[k].name, runs: 0, cash: 0, tour: 0, hands: 0, nDec: 0, loss: 0, net: 0, itm: 0, exploits: 0 };
    x.runs++; x.hands += r.hands || 0;
    const s = r.stats || {}; x.nDec += s.nDec || 0; x.loss += s.loss || 0;
    if (r.kind === 'cash') { x.cash++; x.net += r.heroNet || 0; } else { x.tour++; if (r.prize > 0) x.itm++; }
    rows.set(k, x); byRun.set(r.id, x);
  }
  if (PT.ELO) for (const h of hands || []) { const x = h && byRun.get(h.run); if (x && Array.isArray(h.dec)) for (const d of h.dec) if (PT.ELO.glyph(d).cls === 'exploit') x.exploits++; }
  const order = LIST.map(p => p.id).concat('custom');
  return [...rows.values()].map(x => Object.assign(x, { perDec: x.nDec ? x.loss / x.nDec : 0, itmRate: x.tour ? x.itm / x.tour : null })).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}

PT.POOLS = { LIST, get, runCfg, seatTypes, usdOf, summary };
})(typeof window !== 'undefined' ? window : globalThis);
