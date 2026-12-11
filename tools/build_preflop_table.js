#!/usr/bin/env node
/* Builds the preflop strategy table inside public/js/preflop_data.js (the block between DATA-BEGIN and DATA-END).

   node tools/build_preflop_table.js                    rebuild the baseline; imported nodes are kept
   node tools/build_preflop_table.js --import FILE ...  add charts from CSV or JSON files (a node with the same key
                                                        and depth is replaced)
   node tools/build_preflop_table.js --drop-imports     remove every imported node
   node tools/build_preflop_table.js --check            validate the table as shipped; writes nothing
   --out FILE                                           write that file instead (it must contain the data block)

   Baseline: heads-up push/fold solved by pushfold_cfr.js (chip EV), the small blind's shove and the big blind's call,
   at 2-15bb effective, with and without a big-blind ante, for both formats. Checked on the way out: every
   node decodes to within half a step (1/500) of the solved shares (two-action nodes round to the nearest 250th), shoves and calls narrow as stacks deepen, and the
   solves reached 0.005bb exploitability.

   CSV: a header row, then one row per hand class:
     format,n,pos,sit,depth,hand,fold,call,raise[,jam][,stage][,sz]
     cash,6,CO,rfi,100,AKs,0,0,1
   Shares as fractions or percentages (a row summing to about 100 is read as percentages). jam = 1 marks the node's
   raise as an all-in. JSON: [{ format, n, pos, sit, depth, jam?, stage?, sz?, strategy: { "AKs": [fold, call, raise], ... },
   ev?: { "AKs": [fold, call, raise], ... } }], or { fold, call, raise } objects in place of the arrays.
   Every node needs all 169 classes, each summing to 1 (within 0.02; rescaled), a format of cash, cash+ante, mtt or
   mtt+ante, a table size of 2-9, positions that exist at that size, and a situation rfi, vsOpen@POS, vsJam@POS,
   squeeze@POS, vs3bet@POS or vs4bet@POS. Optional (table v 2): stage chip (the default), bubble or final, which goes
   into the key as a fifth part when not chip; sz, the node's raise-to in big blinds; ev, all 169 classes' EVs in big
   blinds relative to folding (stored in 0.01bb steps, ±327.67bb). */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const ROOT = path.resolve(__dirname, '..'), JS = path.join(ROOT, 'public', 'js'), TABLE = path.join(JS, 'preflop_data.js');
const FORMATS = ['cash', 'cash+ante', 'mtt', 'mtt+ante'], STAGES = ['chip', 'bubble', 'final'], NCL = 169, BB = 100;
const BASE_DEPTHS = [2, 3, 4, 5, 6, 7, 8, 10, 12, 15];

/* the engine in its own context (no globals leak into the caller) */
function engine(tableFile) {
  const ctx = { console, performance, atob, btoa, Buffer }; ctx.globalThis = ctx; vm.createContext(ctx);
  for (const f of ['core', 'eqdata', 'strategy', 'game', 'pushfold_cfr']) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
  vm.runInContext(fs.readFileSync(tableFile || TABLE, 'utf8'), ctx, { filename: 'preflop_data.js' });
  ctx.PT.initStrategy();
  return ctx.PT;
}
const fail = (where, msg) => { throw new Error(`${where}: ${msg}`); };

/* one node: { format, n, pos, sit, depth, jam, stage?, sz?, ev?, p: Float32Array(507) } → validated and normalised */
function validate(PT, nd, where) {
  if (!FORMATS.includes(nd.format)) fail(where, `format "${nd.format}" is not one of ${FORMATS.join(', ')}`);
  const n = +nd.n; if (!Number.isInteger(n) || n < 2 || n > 9) fail(where, `table size "${nd.n}" is not 2-9`);
  const names = PT.POS[n];
  if (!names.includes(nd.pos)) fail(where, `position "${nd.pos}" does not exist ${n}-handed (${names.join(', ')})`);
  const m = /^(rfi|(?:vsOpen|vsJam|squeeze|vs3bet|vs4bet)@(.+))$/.exec(nd.sit || '');
  if (!m) fail(where, `situation "${nd.sit}" is not rfi, vsOpen@POS, vsJam@POS, squeeze@POS, vs3bet@POS or vs4bet@POS`);
  const vs = m[2];
  if (vs && (!names.includes(vs) || vs === nd.pos)) fail(where, `situation "${nd.sit}": ${vs} is not another position ${n}-handed`);
  if (nd.pos === 'BB' && nd.sit === 'rfi') fail(where, 'the big blind is never first in');
  const d = +nd.depth; if (!(d > 0 && d <= 1000)) fail(where, `depth "${nd.depth}" is not a stack in big blinds (0-1000]`);
  const p = nd.p;
  if (!p || p.length !== NCL * 3) fail(where, 'needs shares for all 169 classes');
  for (let k = 0; k < NCL; k++) {
    const f = p[k * 3], c = p[k * 3 + 1], r = p[k * 3 + 2], s = f + c + r;
    if (![f, c, r].every(x => Number.isFinite(x) && x >= 0)) fail(where, `${PT.className(k)}: shares must be numbers ≥ 0`);
    if (Math.abs(s - 1) > 0.02) fail(where, `${PT.className(k)}: shares sum to ${s.toFixed(3)}, not 1`);
    p[k * 3] = f / s; p[k * 3 + 1] = c / s; p[k * 3 + 2] = r / s;
  }
  const stage = nd.stage == null || nd.stage === '' ? 'chip' : nd.stage;
  if (!STAGES.includes(stage)) fail(where, `stage "${nd.stage}" is not one of ${STAGES.join(', ')}`);
  let sz = null;
  if (nd.sz != null && nd.sz !== '') { sz = +nd.sz; if (!(sz > 0 && sz <= 1000)) fail(where, `sz "${nd.sz}" is not a raise-to in big blinds (0-1000]`); }
  let ev = null;
  if (nd.ev != null) {
    if (nd.ev.length !== NCL * 3) fail(where, 'ev needs values for all 169 classes');
    ev = Float32Array.from(nd.ev);
    for (let x = 0; x < NCL * 3; x++) if (!Number.isFinite(ev[x]) || Math.abs(ev[x]) > 327.67) fail(where, `${PT.className(Math.floor(x / 3))}: EVs must be numbers within ±327.67bb`);
  }
  const k = [nd.format, n, nd.pos, nd.sit]; if (stage !== 'chip') k.push(stage);
  return { k: k.join('|'), d, jam: nd.jam ? 1 : 0, sz, ev, p };
}
const truthy = x => x === true || x === 1 || /^(1|true|yes|y)$/i.test(String(x == null ? '' : x).trim());
function classIndex(PT, name, where) {
  const k = PT.parseClass(String(name).trim());
  if (!(k >= 0 && k < NCL)) fail(where, `"${name}" is not a hand class (AA, AKs, AKo, ...)`);
  return k;
}
/* CSV text → nodes (validated) */
function parseCSV(PT, text, file) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  if (!lines.length) fail(file, 'empty');
  const head = lines[0].split(',').map(s => s.trim().toLowerCase());
  const col = name => { const i = head.indexOf(name); if (i < 0 && name !== 'jam') fail(file, `header needs a "${name}" column`); return i; };
  const col2 = name => head.indexOf(name); // optional columns
  const C = Object.assign(Object.fromEntries(['format', 'n', 'pos', 'sit', 'depth', 'hand', 'fold', 'call', 'raise', 'jam'].map(x => [x, col(x)])), { stage: col2('stage'), sz: col2('sz') });
  const groups = new Map();
  lines.slice(1).forEach((line, li) => {
    const cells = line.split(',').map(s => s.trim()), where = `${file} line ${li + 2}`;
    const stage = C.stage >= 0 ? cells[C.stage] || 'chip' : 'chip';
    const key = [cells[C.format], cells[C.n], cells[C.pos], cells[C.sit], cells[C.depth], stage].join('|');
    if (!groups.has(key)) groups.set(key, { format: cells[C.format], n: +cells[C.n], pos: cells[C.pos], sit: cells[C.sit], depth: +cells[C.depth], stage, sz: C.sz >= 0 ? cells[C.sz] : null, jam: false, rows: new Map(), where });
    const g = groups.get(key), k = classIndex(PT, cells[C.hand], where);
    if (g.rows.has(k)) fail(where, `${cells[C.hand]} is listed twice for ${key}`);
    let v = [cells[C.fold], cells[C.call], cells[C.raise]].map(Number);
    if (v.some(x => !Number.isFinite(x))) fail(where, 'fold, call and raise must be numbers');
    if (v[0] + v[1] + v[2] > 1.5) v = v.map(x => x / 100); // percentages
    g.rows.set(k, v);
    if (C.jam >= 0 && truthy(cells[C.jam])) g.jam = true;
  });
  return [...groups.values()].map(g => {
    if (g.rows.size !== NCL) fail(g.where, `${g.format}|${g.n}|${g.pos}|${g.sit}|${g.depth}: ${NCL - g.rows.size} of the 169 classes are missing`);
    const p = new Float32Array(NCL * 3); for (const [k, v] of g.rows) { p[k * 3] = v[0]; p[k * 3 + 1] = v[1]; p[k * 3 + 2] = v[2]; }
    return validate(PT, Object.assign(g, { p }), g.where);
  });
}
/* JSON text → nodes (validated) */
function parseJSON(PT, text, file) {
  let data; try { data = JSON.parse(text); } catch (e) { fail(file, 'not valid JSON: ' + e.message); }
  if (!Array.isArray(data)) data = data && Array.isArray(data.nodes) ? data.nodes : fail(file, 'expected an array of nodes');
  return data.map((nd, i) => {
    const where = `${file} node ${i + 1}`;
    if (!nd || typeof nd.strategy !== 'object') fail(where, 'needs a "strategy" object of hand class → shares');
    const p = new Float32Array(NCL * 3), seen = new Set();
    for (const [name, v] of Object.entries(nd.strategy)) {
      const k = classIndex(PT, name, where);
      if (seen.has(k)) fail(where, `${name} given twice`); seen.add(k);
      let x = Array.isArray(v) ? v.map(Number) : [v && v.fold, v && v.call, v && v.raise].map(Number);
      if (x.length !== 3 || x.some(y => !Number.isFinite(y))) fail(where, `${name}: needs [fold, call, raise]`);
      if (x[0] + x[1] + x[2] > 1.5) x = x.map(y => y / 100);
      p[k * 3] = x[0]; p[k * 3 + 1] = x[1]; p[k * 3 + 2] = x[2];
    }
    if (seen.size !== NCL) fail(where, `${NCL - seen.size} of the 169 classes are missing`);
    let ev = null;
    if (nd.ev != null) {
      if (typeof nd.ev !== 'object') fail(where, '"ev" must be an object of hand class → EVs');
      ev = new Float64Array(NCL * 3); const got = new Set();
      for (const [name, v] of Object.entries(nd.ev)) {
        const k = classIndex(PT, name, where);
        if (got.has(k)) fail(where, `ev: ${name} given twice`); got.add(k);
        const x = Array.isArray(v) ? v.map(Number) : [v && v.fold, v && v.call, v && v.raise].map(Number);
        if (x.length !== 3 || x.some(y => !Number.isFinite(y))) fail(where, `ev: ${name} needs [fold, call, raise]`);
        ev[k * 3] = x[0]; ev[k * 3 + 1] = x[1]; ev[k * 3 + 2] = x[2];
      }
      if (got.size !== NCL) fail(where, `ev: ${NCL - got.size} of the 169 classes are missing`);
    }
    return validate(PT, { format: nd.format, n: nd.n, pos: nd.pos, sit: nd.sit, depth: nd.depth, jam: !!nd.jam, stage: nd.stage, sz: nd.sz, ev, p }, where);
  });
}
function readFile(PT, file) {
  const text = fs.readFileSync(file, 'utf8');
  return /\.json$/i.test(file) ? parseJSON(PT, text, file) : parseCSV(PT, text, file);
}
/* the baseline: heads-up push/fold, solved. Heads-up chip EV is the same game in cash and tournament play, so one
   solve per (ante, depth) serves both formats. */
function buildBaseline(PT) {
  const out = [], notes = [];
  for (const ante of [false, true]) {
    let prevPush = 1, prevCall = 1;
    for (const d of BASE_DEPTHS) {
      const X = d * BB;
      const sol = PT.pushFoldSolve({ TS: X, TB: X, cS: BB / 2, cB: BB, D: ante ? BB : 0 }, { maxMs: 1e9, maxIter: 20000, target: 0.005 });
      if (!(sol.expl <= 0.005)) fail('baseline', `${ante ? 'ante' : 'no ante'} ${d}bb: push/fold solve stopped at ${sol.expl.toFixed(4)}bb`);
      const push = new Float32Array(NCL * 3), call = new Float32Array(NCL * 3);
      for (let k = 0; k < NCL; k++) { push[k * 3] = 1 - sol.push[k]; push[k * 3 + 2] = sol.push[k]; call[k * 3] = 1 - sol.call[k]; call[k * 3 + 1] = sol.call[k]; }
      const ps = sol.pushShare(), cs = sol.callShare();
      if (ps > prevPush + 0.02 || cs > prevCall + 0.03) fail('baseline', `${ante ? 'ante' : 'no ante'} ${d}bb: push ${ps.toFixed(3)} / call ${cs.toFixed(3)} widened with depth`);
      prevPush = ps; prevCall = cs;
      for (const format of ante ? ['cash+ante', 'mtt+ante'] : ['cash', 'mtt']) {
        out.push(validate(PT, { format, n: 2, pos: 'BTN', sit: 'rfi', depth: d, jam: true, p: Float32Array.from(push) }, `baseline ${format} ${d}bb BTN`));
        out.push(validate(PT, { format, n: 2, pos: 'BB', sit: 'vsJam@BTN', depth: d, p: Float32Array.from(call) }, `baseline ${format} ${d}bb BB`));
      }
      notes.push(`${ante ? 'ante   ' : 'no ante'} ${String(d).padStart(2)}bb: push ${(100 * ps).toFixed(1)}%  call ${(100 * cs).toFixed(1)}%  (${sol.iters} iterations, ${sol.expl.toFixed(4)}bb)`);
    }
  }
  return { nodes: out.map(x => Object.assign(x, { src: 'solver' })), notes };
}
/* nodes → stored records (and back) */
function toRecord(PT, nd) {
  const bytes = PT.preflopEncode(nd.p), back = PT.preflopDecode(bytes);
  for (let x = 0; x < NCL * 3; x++) if (Math.abs(back[x] - nd.p[x]) > 2 / 3 / 250 + 1e-6) fail(nd.k + ' ' + nd.d, 'does not survive encoding');
  const r = { k: nd.k, d: nd.d, src: nd.src, s: PT.preflopB64.enc(bytes) }; if (nd.jam) r.jam = 1;
  if (nd.sz) r.sz = Math.round(nd.sz * 1000) / 1000;
  if (nd.ev) {
    const eb = PT.preflopEncodeEV(nd.ev), eback = PT.preflopDecodeEV(eb);
    for (let x = 0; x < NCL * 3; x++) if (Math.abs(eback[x] - nd.ev[x]) > 0.005 + 1e-4) fail(nd.k + ' ' + nd.d, 'EVs do not survive encoding');
    r.ev = PT.preflopB64.enc(eb);
  }
  return r;
}
function readTable(file) {
  const text = fs.readFileSync(file, 'utf8'), m = /\/\* DATA-BEGIN[^\n]*\n([\s\S]*?)\n\/\* DATA-END \*\//.exec(text);
  if (!m) fail(file, 'has no DATA-BEGIN / DATA-END block');
  const PT = engine(file);
  return { text, PT, data: PT.PREFLOP_DATA };
}
function checkTable(PT, data, where) {
  const seen = new Set();
  for (const r of data.nodes) {
    const id = r.k + ' @' + r.d;
    if (seen.has(id)) fail(where, `${id} stored twice`); seen.add(id);
    if (!['solver', 'import', 'baseline'].includes(r.src)) fail(where, `${id}: unknown source "${r.src}"`);
    const parts = r.k.split('|'), [format, n, pos, sit, stage] = parts;
    if (parts.length !== 4 && !(parts.length === 5 && stage !== 'chip')) fail(where, `${id}: a key is FORMAT|N|POS|SIT, with |bubble or |final on ICM spots`);
    const nd = validate(PT, { format, n: +n, pos, sit, stage, depth: r.d, jam: r.jam, sz: r.sz, ev: r.ev ? PT.preflopDecodeEV(PT.preflopB64.dec(r.ev)) : null, p: PT.preflopDecode(PT.preflopB64.dec(r.s)) }, id);
    if (nd.k !== r.k) fail(where, `${id}: key does not round-trip (${nd.k})`);
  }
  return data.nodes.length;
}
function writeTable(file, text, records) {
  const body = 'PT.PREFLOP_DATA = {"v":2,"nodes":[\n' + records.map(r => JSON.stringify(r)).join(',\n') + '\n]};';
  const out = text.replace(/(\/\* DATA-BEGIN[^\n]*\n)[\s\S]*?(\n\/\* DATA-END \*\/)/, (_, a, b) => a + body + b);
  fs.writeFileSync(file, out);
}
function main(argv) {
  const args = argv.slice(), log = [];
  const take = flag => { const i = args.indexOf(flag); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
  const out = take('--out') || TABLE, imports = [];
  let f; while ((f = take('--import'))) imports.push(path.resolve(f));
  const check = args.includes('--check'), dropImports = args.includes('--drop-imports');
  const { text, PT, data } = readTable(out);
  checkTable(PT, data, out);
  if (check) { log.push(`${out}: ${data.nodes.length} nodes, all valid`); return log; }
  const base = buildBaseline(PT);
  log.push(...base.notes);
  const byId = new Map();
  for (const r of data.nodes) if (r.src === 'import' && !dropImports) byId.set(r.k + '@' + r.d, r);
  for (const nd of base.nodes) { const id = nd.k + '@' + nd.d; if (!byId.has(id)) byId.set(id, toRecord(PT, nd)); }
  for (const file of imports) for (const nd of readFile(PT, file)) {
    const id = nd.k + '@' + nd.d; if (byId.has(id)) log.push(`${file}: replaces ${id} (${byId.get(id).src})`);
    byId.set(id, toRecord(PT, Object.assign(nd, { src: 'import' })));
  }
  const records = [...byId.values()].sort((a, b) => a.k < b.k ? -1 : a.k > b.k ? 1 : a.d - b.d);
  writeTable(out, text, records);
  const check2 = readTable(out); checkTable(check2.PT, check2.data, out);
  log.push(`${out}: ${records.length} nodes (${records.filter(r => r.src === 'import').length} imported)`);
  return log;
}
module.exports = { engine, validate, parseCSV, parseJSON, readFile, buildBaseline, toRecord, readTable, checkTable, writeTable, main };
if (require.main === module) {
  try { for (const l of main(process.argv.slice(2))) console.log(l); }
  catch (e) { console.error('build_preflop_table: ' + e.message); process.exit(1); }
}
