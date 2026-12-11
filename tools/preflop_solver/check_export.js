// Dry-run check of a preflop_solver export, without touching the shipped table:
//   node tools/preflop_solver/check_export.js FILE.json
// Stacks are the file's meta.table_depth (a node's depth is the app's effective stack there, 1bb less against a
// big blind that posted a big-blind ante).
// 1. tools/build_preflop_table.js validates every node (parseJSON / validate);
// 2. the nodes are imported into a temporary copy of public/js/preflop_data.js, which must pass checkTable;
// 3. with that copy loaded, each node's spot is dealt (heads-up or 6-max: the seats before the opener fold, the seats
//    left out of the pot fold) and evaluate.js must grade the hero from the chart:
//    method 'Preflop table', fold 0bb, the chart's raise bound to one of the app's own preflop buttons (ADR-008).
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), vm = require('vm');
const ROOT = path.resolve(__dirname, '..', '..'), JS = path.join(ROOT, 'public', 'js');
const B = require('../build_preflop_table.js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'wasm_solver'];
const BB = 100;
function engine(table) {
  const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout }; ctx.globalThis = ctx; vm.createContext(ctx);
  for (const f of MODS) vm.runInContext(fs.readFileSync(f === 'preflop_data' ? table : path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
  ctx.PT.initStrategy();
  return ctx.PT;
}
let pass = 0, fail = 0;
function ok(c, msg) { console.log((c ? 'PASS ' : 'FAIL ') + msg); c ? pass++ : fail++; }

const file = process.argv[2];
if (!file) { console.error('usage: node tools/preflop_solver/check_export.js FILE.json'); process.exit(2); }
const text = fs.readFileSync(file, 'utf8'), raw = JSON.parse(text).nodes, tableDepth = +(JSON.parse(text).meta || {}).table_depth || 0;
let nodes = null;
try { nodes = B.parseJSON(B.engine(), text, file); } catch (e) { ok(false, 'validate: ' + e.message); }
if (nodes) {
  ok(nodes.length === raw.length && nodes.every(n => n.ev && n.ev.length === 507), `validate: build_preflop_table.js accepts all ${nodes.length} nodes (${nodes.map(n => n.k + '@' + n.d).join(', ')}), each with EVs`);
  ok(raw.every(n => Object.values(n.ev).every(v => v[0] === 0)), 'EV convention: every class folds for exactly 0.00bb (EVs relative to folding)');
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-solver-')), table = path.join(tmp, 'preflop_data.js');
try {
  fs.copyFileSync(path.join(JS, 'preflop_data.js'), table);
  const log = B.main(['--import', path.resolve(file), '--out', table]);
  const P = engine(table), n = B.checkTable(B.engine(table), P.PREFLOP_DATA, 'copy');
  ok(n > 0 && raw.every(r => P.PREFLOP_DATA.nodes.some(x => x.k.startsWith(`${r.format}|${r.n}|${r.pos}|${r.sit}`) && x.d === r.depth)), `import into a temporary table copy: ${log[log.length - 1].replace(table, 'the copy')}`);
  const find = (pos, sit) => raw.find(r => r.pos === pos && r.sit === sit);
  for (const r of raw) {
    const POS = P.POS[r.n], seat = s => POS.indexOf(s);
    const m = /^(rfi|vsOpen|vsJam|vs3bet|vs4bet)(?:@([\w+]+))?$/.exec(r.sit);
    if (!m) { console.log(`skip ${r.pos} ${r.sit}: no fixed line to deal`); continue; }
    // the line: [seat, raise-to node or null for a fold] in table order up to the hero's decision
    const [O, D] = m[1] === 'rfi' || m[1] === 'vs3bet' ? [r.pos, m[2]] : [m[2], r.pos];
    const open = find(O, 'rfi'), steps = [];
    if (!open) { console.log(`skip ${r.pos} ${r.sit}: no ${O} rfi node in the file`); continue; }
    for (let s = 0; s < seat(O); s++) steps.push([s, null]);
    if (m[1] !== 'rfi') {
      steps.push([seat(O), open]);
      for (let s = seat(O) + 1; s < seat(D); s++) steps.push([s, null]);
      if (m[1] === 'vs3bet' || m[1] === 'vs4bet') {
        steps.push([seat(D), find(D, `vsOpen@${O}`)]);
        for (let s = seat(D) + 1; s < r.n; s++) steps.push([s, null]);
        if (m[1] === 'vs4bet') steps.push([seat(O), find(O, `vs3bet@${D}`)]);
      }
    }
    const h = seat(r.pos);
    const G = P.createHand({ format: r.format.replace('+ante', ''), ante: r.format.endsWith('+ante'), heroCards: P.parseCards('AhAs') }, POS.map((_, i) => ({ name: 'P' + i, type: i === h ? 'hero' : 'reg', stack: (tableDepth || r.depth) * BB })));
    let dealt = true;
    for (const [s, node] of steps) {
      if (G.toAct !== s) { dealt = false; break; }
      if (!node) P.act(G, s, 'fold'); else P.act(G, s, 'raise', node.jam ? P.legal(G, s).maxTo : Math.round(node.sz * BB));
    }
    if (!dealt || G.toAct !== h) { ok(false, `${r.pos} ${r.sit}: could not deal the line (seat ${G.toAct} to act)`); continue; }
    const key = P.preflopNode(G, h), E = P.evaluate(G, h, {}), L = P.legal(G, h);
    const iF = E.opts.findIndex(o => o.kind === 'fold'), rows = E.res.base;
    const iR = rows.findIndex((x, i) => x.solver && E.opts[i].kind === 'raise');
    const want = r.jam ? L.maxTo : r.sz * BB;
    const aa = P.parseClass('AA'), evR = r.ev.AA[2];
    const bound = iR >= 0 && (r.jam ? E.opts[iR].to >= L.maxTo : Math.abs(E.opts[iR].to - want) <= Math.max(0.15 * want, 50));
    ok(key && key.key === `${r.format}|${r.n}|${r.pos}|${r.sit}` && E.method === 'Preflop table' && rows[iF].ev === 0 && bound && Math.abs(rows[iR].ev - evR) < 0.006 && Math.abs(rows[iR].freq - P.preflopLookup(key.key, r.depth).p[aa * 3 + 2]) < 1e-6,
      `${r.pos} ${r.sit} at ${r.depth}bb (${r.n}-handed): "${E.method}", fold ${rows[iF] && rows[iF].ev}bb, the chart's ${r.jam ? 'all-in' : 'raise to ' + r.sz + 'bb'} bound to the button "${iR >= 0 ? E.opts[iR].label : 'none'}" (AA ${iR >= 0 ? rows[iR].ev.toFixed(2) : '?'}bb, chart ${evR.toFixed(2)}bb)`);
  }
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
