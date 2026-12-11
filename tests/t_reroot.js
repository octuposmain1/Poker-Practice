/* When does a river grade re-root? A measurement of the rule, not a test of the app's timing.
   Usage: node tests/t_reroot.js [--cash N (120)] [--icm N (60)] [--json OUT]

   River CFR solves the whole river street and reads the hero's values at the decision. When the opponent's line is
   (almost) never taken in that solve, its range at the decision is too thin to value against, and the app solves again
   from the decision with the tracked ranges ("re-rooting"). The test is the opponent's reach at the decision as a share
   of its range at the river start, against a threshold (PT.REROOT_SHARE).

   That share falls as the solve converges, so the quick grade (120 ms) and the final grade (0.01% of the pot) can land
   on opposite sides of the threshold and value the hand against different ranges. For each spot this records the share
   at the quick budget (WebAssembly single-threaded, as the app's engine worker) and at the final grade's budget, and for
   shares between 1e-4 and 1e-2 at the final budget, once more after 4 times as many iterations (a line still taken at
   equilibrium keeps its share; a line the equilibrium drops keeps falling).
   Reported for thresholds 1e-4 (shipped), 3e-4, 1e-3 and 3e-3:
     agree       the quick and the final grade make the same choice
     thin        the final grade re-roots although the line keeps at least half its share after 4x the iterations
                 (a line the equilibrium still takes, rarely; one it drops loses most of its share, as DCFR's
                 average strategy forgets it)
   And the provisional band: a quick grade that does not re-root, at a share under PT.PROVISIONAL_SHARE, is marked
   provisional in the app (the final grade may re-root where it did not).
   Checks: the shipped threshold agrees in at least 90% of spots and re-roots no thin line; the band marks every spot
   where the final grade re-roots and the quick one does not, and no more than 15% of spots; the quick grade
   (PT.evaluate) reports a share that matches its own re-root choice; and for every spot, the final grade (PT.evaluate
   deep) re-roots exactly when the final-budget share is under the shipped threshold. */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const args = process.argv.slice(2);
const optArg = (name, def) => { const i = args.indexOf(name); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const N_CASH = +optArg('--cash', 120), N_ICM = +optArg('--icm', 60), jsonOut = optArg('--json', null);
const ROOT = path.resolve(__dirname, '..'), PUB = path.join(ROOT, 'public'), JS = path.join(PUB, 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'wasm_solver'];
const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, URL }; ctx.globalThis = ctx; vm.createContext(ctx);
for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
const PT = ctx.PT; PT.initStrategy();
const SP = require('./lib/spots.js')(PT);
let pass = 0, fail = 0;
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else fail++; }
const T0 = Date.now(), lap = () => ((Date.now() - T0) / 1000).toFixed(0) + 's';

const st = require(path.join(PUB, 'pkg-st', 'solver_wasm.js'));
st.initSync({ module: fs.readFileSync(path.join(PUB, 'pkg-st', 'solver_wasm_bg.wasm')) });
PT.wasmUse(st, 'st', 1); PT.wasmWarm();

const SHIP = PT.REROOT_SHARE, PROV = PT.PROVISIONAL_SHARE, THETAS = [1e-4, 3e-4, 1e-3, 3e-3];
const QUICK = { maxIter: 600, maxMs: 120, target: 0.002 }, FINAL = PT.DEEP_BUDGET.river;
/* spots from seeds spread across the 32-bit range (as tests/t_accuracy.js) */
function spread(n, opt, base, keep) {
  const out = [];
  for (let i = 0; out.length < n && i < n * 80; i++) {
    const seed = (base + i * 0x9E3779B1) >>> 0, G = SP.spotAt(3, seed, typeof opt === 'function' ? opt(out.length) : opt);
    if (G && keep(G)) out.push({ G, seed });
  }
  return out;
}
const spots = [
  ...spread(N_CASH, k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false }), 81000, G => SP.nLive(G) === 2 && !G.prizes),
  ...spread(N_ICM, { format: 'mtt', stage: 'bubble', tableSize: 9 }, 82000, G => SP.nLive(G) === 2 && G.n === 4 && !!G.prizes)];
console.log(`== re-rooting on ${spots.length} river spots (shipped threshold ${SHIP}) ==`);

/* the opponent's reach at the decision as a share of its river-start range, after a solve with these limits
   (Infinity when the line is not on the solve's tree) */
function share(spec, lim) {
  const sol = PT.riverSolve(Object.assign({}, spec, lim)), node = sol.nodeAt(spec.tree.line);
  let root = 0; for (const x of spec.w[1 - spec.hp]) root += x;
  if (node < 0) return { s: -1, iters: sol.iters };
  const v = sol.valuesAt(node, spec.heroIdx);
  return { s: v && Number.isFinite(v.oppMass) ? v.oppMass / root : 0, iters: sol.iters };
}
const rows = [];
for (const { G, seed } of spots) {
  const h = G.hero, E0 = PT.evaluate(G, h, {});
  if (E0.method !== 'River CFR') continue;
  const sizes = E0.opts.filter(o => o.kind === 'raise').map(o => o.to);
  const spec = PT.riverSpec(G, h, 'base', sizes, false, false);
  if (!spec || spec.heroIdx < 0) continue;
  const q = share(spec, QUICK), f = share(spec, { maxIter: FINAL.maxIter, maxMs: FINAL.maxMs, target: FINAL.target });
  let x = null;
  if (f.s >= 1e-4 && f.s < 1e-2) x = share(spec, { maxIter: 4 * f.iters, maxMs: 4 * FINAL.maxMs, target: 0 });
  const Ed = PT.evaluate(G, h, { deep: true, budget: { maxMs: 1e9, lockMs: 1e9 } });
  // the quick grade's own record: its share and whether it re-rooted on it (E0 above, the app's path)
  const qs = E0.cfr.lineShare, qOwn = Number.isFinite(qs) && qs >= 0 && qs <= 1 + 1e-9 && !!E0.cfr.rerooted === (qs <= SHIP);
  rows.push({ seed, icm: !!G.prizes, quick: q.s, quickIters: q.iters, final: f.s, finalIters: f.iters, longer: x ? x.s : null, longerIters: x ? x.iters : null, deepRerooted: Ed.fail ? null : !!Ed.cfr.rerooted, appShare: qs, appRerooted: !!E0.cfr.rerooted, appConsistent: qOwn });
  const r = rows[rows.length - 1];
  if (rows.length % 12 === 0) console.log(`   ${rows.length} spots (${lap()})`);
  if (r.quick >= 0 && r.quick < 5e-2 || r.final >= 0 && r.final < 5e-2) console.log(`   #${seed}${r.icm ? ' ICM' : ''}: quick ${r.quick.toExponential(1)} (${r.quickIters} it), final ${r.final.toExponential(1)} (${r.finalIters} it)${r.longer != null ? `, 4x longer ${r.longer.toExponential(1)}` : ''}`);
}
const reroot = (s, th) => s < th; // s = −1 (off the tree) re-roots under any threshold
const thin = r => r.longer != null && r.longer >= 0.5 * r.final;
console.log(`\n   ${rows.length} spots graded by River CFR; threshold → quick and final grade agree / the final re-roots / re-roots a thin line`);
const out = {};
for (const th of THETAS) {
  const agree = rows.filter(r => reroot(r.quick, th) === reroot(r.final, th)).length;
  const fr = rows.filter(r => reroot(r.final, th)).length;
  const thinRe = rows.filter(r => reroot(r.final, th) && thin(r)).length;
  out[th] = { agree, finalReroots: fr, thinReroots: thinRe };
  console.log(`   ${th.toExponential(0)}: agree ${agree}/${rows.length}, final re-roots ${fr}, thin lines re-rooted ${thinRe}${th === SHIP ? '   (shipped)' : ''}`);
}
const S = out[SHIP];
/* the provisional band at the shipped threshold */
const missQ = rows.filter(r => !reroot(r.quick, SHIP) && reroot(r.final, SHIP)), missF = rows.filter(r => reroot(r.quick, SHIP) && !reroot(r.final, SHIP));
const band = r => !reroot(r.quick, SHIP) && r.quick < PROV, flagged = rows.filter(band);
console.log(`   provisional band (quick share under ${PROV}, no re-root): marks ${flagged.length}/${rows.length} spots; the final grade re-roots where the quick one does not in ${missQ.length} (${missQ.filter(band).length} marked), the reverse in ${missF.length}`);
const appOff = rows.filter(r => !r.appConsistent);
ok(S && S.agree >= 0.9 * rows.length, `shipped threshold: quick and final grade make the same re-root choice in ${S && S.agree}/${rows.length} spots (at least 90%)`);
ok(S && S.thinReroots === 0, `shipped threshold re-roots no line the equilibrium still takes (${S && S.thinReroots})`);
ok(missQ.every(band), `the band marks every spot where the final grade re-roots and the quick one does not (${missQ.filter(band).length}/${missQ.length})${missQ.some(r => !band(r)) ? ': not ' + missQ.filter(r => !band(r)).map(r => '#' + r.seed + ' at ' + r.quick.toExponential(1)).join(', ') : ''}`);
ok(flagged.length <= 0.15 * rows.length, `the band marks at most 15% of spots (${flagged.length}/${rows.length})`);
ok(appOff.length === 0, `the quick grade (PT.evaluate) reports a share in [0, 1] that matches its own re-root choice in every spot${appOff.length ? ': not ' + appOff.map(r => '#' + r.seed).join(', ') : ''}`);
const mism = rows.filter(r => r.deepRerooted !== null && r.deepRerooted !== reroot(r.final, SHIP));
ok(mism.length === 0, `the final grade (PT.evaluate deep) re-roots exactly when the final-budget share is under ${SHIP}${mism.length ? ': not on ' + mism.map(r => '#' + r.seed).join(', ') : ''}`);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ shipped: SHIP, provisional: PROV, thresholds: out, rows }, null, 1));
console.log(`\n${pass} passed, ${fail} failed (${lap()})`);
process.exit(fail ? 1 : 0);
