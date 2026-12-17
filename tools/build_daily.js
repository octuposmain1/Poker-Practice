/* Daily Cup grade packs (W2.1, ADR-014): solve every spot of each day once, with the spot's fixed seed and the
   iteration-only budget, and write public/daily/YYYY-MM-DD.json, so every device shows the same grades.
   node tools/build_daily.js [--from YYYY-MM-DD] [--days N]      (defaults: from the first cup, 62 days)
   A day already packed for the same spots is kept as it is. */
'use strict';
const path = require('path'), fs = require('fs');
const D = path.join(__dirname, '..', 'public'), OUT = path.join(D, 'daily');
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'elo', 'pools', 'ladder', 'daily'].forEach(f => require(path.join(D, 'js', f + '.js')));
const PT = globalThis.PT; PT.initStrategy();
const DY = PT.DAILY;
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const from = arg('--from', DY.EPOCH), days = Math.max(1, Math.min(400, +arg('--days', 62) || 62));
if (!DY.keyValid(from)) { console.error('bad --from date'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
let made = 0, kept = 0, bytes = 0;
const T0 = Date.now();
for (let d = 0; d < days; d++) {
  const k = DY.addDays(from, d), file = path.join(OUT, k + '.json'), day = DY.generate(k);
  let old = null; try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* none yet */ }
  if (DY.packOk(old, k) && old.iters === DY.BUDGET.maxIter && day.spots.every(sp => old.spots[sp.i].id === DY.spotId(sp))) { kept++; continue; }
  const spots = day.spots.map(sp => {
    const G = DY.game(sp);
    PT.seed(DY.seedOf(k, sp.i));
    const E = PT.evaluate(G, G.hero, { budget: DY.BUDGET, mode: 'dcfr' });
    return { i: sp.i, id: DY.spotId(sp), E: DY.packE(E) };
  });
  const txt = JSON.stringify({ v: 1, key: k, no: DY.cupNo(k), iters: DY.BUDGET.maxIter, spots });
  fs.writeFileSync(file, txt); made++; bytes += txt.length;
}
console.log(`${made} packs written${made ? ` (${(bytes / made / 1024).toFixed(1)}KB each)` : ''}, ${kept} kept, ${((Date.now() - T0) / 1000).toFixed(1)}s`);
