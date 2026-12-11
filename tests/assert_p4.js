// Stage 2 Node checks: cash evGraph plumbing; sng/mtt have none; graph/evGraph stay aligned.
const d = process.argv[2];
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs'].forEach(f => require(d + '/js/' + f + '.js'));
const PT = globalThis.PT; PT.initStrategy(); PT.seed(5);
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('PASS', m); } else { fail++; console.log('FAIL', m); } };
function play(G) { let g = 0; while (!G.over && g++ < 300) { const a = PT.stepAction(G); if (a) { PT.act(G, a.i, a.kind, a.to); continue; } const ch = PT.botDecide(G, G.toAct); PT.act(G, G.toAct, ch.kind, ch.to); } }
const run = PT.createRun({ kind: 'cash', size: 6, depth: 100, hands: 30, opp: 'mix', exam: false });
ok(Array.isArray(run.evGraph) && run.evGraph.length === 1 && run.evGraph[0] === 0, 'new cash run starts evGraph at [0]');
let lossSum = 0;
for (let k = 0; k < 30 && run.status === 'live'; k++) {
  const G = PT.runSetupHand(run); play(G);
  const l = (k % 3) * 0.37; lossSum += l;
  PT.runAfterHand(run, G, { n: 1, loss: l, good: l ? 0 : 1 });
}
ok(run.evGraph.length === run.graph.length, `evGraph and graph aligned (${run.evGraph.length} = ${run.graph.length})`);
ok(run.evGraph.every((v, i) => i === 0 || v >= run.evGraph[i - 1] - 1e-9), 'evGraph never decreases');
ok(Math.abs(run.evGraph[run.evGraph.length - 1] - lossSum) < 0.02, `evGraph ends at the run's total EV lost (${run.evGraph[run.evGraph.length - 1]} vs ${lossSum.toFixed(2)})`);
ok(JSON.stringify(run).length < 60000, `cash run document stays small (${JSON.stringify(run).length} bytes for ${run.hands} hands)`);
const sng = PT.createRun({ kind: 'sng', size: 6, struct: 'turbo', opp: 'mix', exam: false });
ok(sng.evGraph === undefined, 'tournaments carry no evGraph');
// blinds countdown inputs: hpl - hil counts down to 1, then the level goes up
const t = PT.createRun({ kind: 'sng', size: 6, struct: 'hyper', opp: 'mix', exam: false }), hpl = PT.STRUCT.hyper.hpl, seen = [];
for (let k = 0; k < hpl + 1 && t.status === 'live'; k++) { seen.push([t.level, hpl - t.hil]); const G = PT.runSetupHand(t); play(G); PT.runAfterHand(t, G, null); }
ok(seen[0][1] === hpl && seen[hpl - 1][1] === 1 && (seen[hpl] ? seen[hpl][0] === 1 && seen[hpl][1] === hpl : true), `blinds countdown ${seen.map(x => x[1]).join(',')} with the level up after it reaches 1`);
console.log(`\n${pass} passed, ${fail} failed`);
