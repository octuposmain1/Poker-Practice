/* "Your strategy" grid: PT.heroStrategy from river solves, and that saved hands never carry it.
   node tests/t_hero.js */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm');
const ROOT = path.resolve(__dirname, '..'), JS = path.join(ROOT, 'public', 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'wasm_solver'];
const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout }; ctx.globalThis = ctx; vm.createContext(ctx);
for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
const PT = ctx.PT; PT.initStrategy();
let pass = 0, fail = 0;
function ok(c, m) { console.log((c ? 'PASS ' : 'FAIL ') + m); c ? pass++ : fail++; }

function botStep(G) {
  const a = PT.stepAction(G); if (!a) return false;
  const L = PT.legal(G, a.i); let k = a.kind;
  if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
  PT.act(G, a.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0);
  return true;
}
function riverSpot(seed) {
  PT.seed(seed);
  const G = PT.setupSpot({ mode: 'random', villainType: 'mix', format: 'cash', tableSize: 2, depth: 100, stage: 'chip', ante: false });
  let g = 0;
  while (!G.over && g++ < 400) {
    if (G.toAct === G.hero && G.phase !== 'script') {
      if (G.street === 3) break;
      const L = PT.legal(G, G.hero); PT.act(G, G.hero, L.toCall ? 'call' : 'check', 0); continue;
    }
    if (!botStep(G)) { if (G.toAct === G.hero && G.phase !== 'script') continue; break; }
  }
  return !G.over && G.toAct === G.hero && G.street === 3 && G.riverStart ? G : null;
}

// 1. heroStrategy on river solves
let n = 0, got = 0, bad = [];
for (let s = 52000; n < 6 && s < 52000 + 600; s++) {
  const G = riverSpot(s); if (!G) continue;
  const E = PT.evaluate(G, G.hero); if (E.method !== 'River CFR') continue;
  n++;
  const H = E.cfr && E.cfr.hero; if (!H) { bad.push(s + ': no hero strategy'); continue; }
  got++;
  const k = H.k, err = [];
  if (H.labels.length !== k || H.kinds.length !== k) err.push('label count');
  if (H.labels.some(l => typeof l !== 'string' || !l || /NaN|undefined/.test(l))) err.push('label ' + H.labels.join('|'));
  if (H.g.length !== 169 * k || H.m.length !== 169) err.push('sizes');
  if (H.cs.length !== H.ids.length * k) err.push('combo mix size');
  if (!H.b || H.b.length !== 169) err.push('no brightness');
  else { let bx = 0; for (let c = 0; c < 169; c++) { if ((H.b[c] > 0) !== (H.m[c] > 0)) err.push('brightness vs range'); if (H.b[c] > bx) bx = H.b[c]; } if (Math.abs(bx - 1) > 1e-6) err.push('max brightness ' + bx); }
  if (new Set(H.ids).size !== H.ids.length || [...H.ids].some(x => x < 0 || x >= 1326)) err.push('combo ids');
  if ([...H.ids].some(x => !(H.m[PT.CCL[x]] > 0))) err.push('combo outside its class');
  let mx = 0, cls = 0;
  for (let c = 0; c < 169; c++) {
    const m = H.m[c]; if (!(m >= 0 && m <= 1 + 1e-6)) err.push('reach ' + m); if (m > mx) mx = m;
    if (!(m > 0)) continue; cls++;
    let t = 0; for (let a = 0; a < k; a++) { const x = H.g[a * 169 + c]; if (!(x >= 0 && x <= 1 + 1e-6)) err.push('mix ' + x); t += x; }
    if (Math.abs(t - 1) > 1e-3) err.push('class sum ' + t.toFixed(4));
  }
  if (Math.abs(mx - 1) > 1e-6) err.push('max reach ' + mx);
  for (let i = 0; i < H.ids.length; i++) { let t = 0; for (let a = 0; a < k; a++) t += H.cs[i * k + a]; if (Math.abs(t - 1) > 1e-3) { err.push('combo sum ' + t); break; } }
  const mine = PT.classOf(G.players[G.hero].hand[0], G.players[G.hero].hand[1]);
  if (!(H.m[mine] > 0)) console.log(`  seed ${s}: hero's ${PT.className(mine)} is outside its modelled range (the grid says so)`);
  if (err.length) bad.push(s + ': ' + [...new Set(err)].slice(0, 4).join('; ')); else console.log(`  seed ${s}: ${cls} classes, ${k} actions (${H.labels.join(', ')})`);
  try { structuredClone(H); } catch (e) { bad.push(s + ': not cloneable for the worker'); }
}
ok(n >= 4, `found ${n} River CFR spots`);
ok(got === n && !bad.length, `hero strategy on every River CFR spot is well formed${bad.length ? ': ' + bad.join(' / ') : ''}`);

// 1b. the exact turn solve (WebAssembly, single-threaded)
(function () {
  let st;
  try { st = require(path.join(ROOT, 'public', 'pkg-st', 'solver_wasm.js')); st.initSync({ module: fs.readFileSync(path.join(ROOT, 'public', 'pkg-st', 'solver_wasm_bg.wasm')) }); }
  catch (e) { ok(false, 'pkg-st loads: ' + (e && e.message)); return; }
  PT.wasmUse(st, 'st', 1); PT.wasmWarm();
  let tried = 0, good = 0; const why = [];
  try {
    for (let s = 61000; good < 2 && tried < 4 && s < 61000 + 800; s++) {
      PT.seed(s);
      const G = PT.setupSpot({ mode: 'random', villainType: 'mix', format: 'cash', tableSize: 2, depth: 40, stage: 'chip', ante: false });
      let g = 0;
      while (!G.over && g++ < 400) {
        if (G.toAct === G.hero && G.phase !== 'script') { if (G.street === 2) break; const L = PT.legal(G, G.hero); PT.act(G, G.hero, L.toCall ? 'call' : 'check', 0); continue; }
        if (!botStep(G)) { if (G.toAct === G.hero && G.phase !== 'script') continue; break; }
      }
      if (G.over || G.toAct !== G.hero || G.street !== 2 || !G.streetStart || G.players.filter(p => !p.folded).length !== 2) continue;
      tried++;
      const R = PT.turnRows(G, G.hero, PT.heroOptions(G, G.hero), { maxMs: 20000, maxIter: 150, target: 0.02, keep: 1 }, ['base']);
      if (!R || R.fail) { why.push(s + ': ' + (R ? R.fail : 'null')); continue; }
      const H = R.info && R.info.hero;
      if (!H) { why.push(s + ': no hero strategy'); continue; }
      let e = 0; for (let c = 0; c < 169; c++) if (H.m[c] > 0) { let t = 0; for (let a = 0; a < H.k; a++) t += H.g[a * 169 + c]; if (Math.abs(t - 1) > 1e-3) e++; }
      if (e || H.labels.some(l => /NaN/.test(l))) { why.push(s + ': ' + e + ' bad classes'); continue; }
      good++; console.log(`  turn seed ${s}: ${H.ids.length} combos, ${H.k} actions (${H.labels.join(', ')})`);
    }
  } finally { PT.wasmUse(null); }
  ok(good >= 1 && good === tried, `exact turn solve gives a well-formed hero strategy (${good}/${tried})${why.length ? ': ' + why.join(' / ') : ''}`);
})();

// 2. guard cases
ok(PT.heroStrategy({ sol: null, spec: {}, node: 0, v: { acts: [] } }, [], []) === null, 'no solver: null');
ok(PT.heroStrategy({ sol: { strategyAt: () => new Float32Array([0.5, 0.2]), reachAt: () => [new Float32Array([1])] }, spec: { hp: 0, combos: { a: [0], b: [1] } }, node: 0, v: { acts: [{ kind: 'check' }, { kind: 'raise', to: 300 }] } }, [], []) === null, 'mix not summing to 1 (bucketed): null');
const H2 = PT.heroStrategy({ sol: { strategyAt: () => new Float32Array([0, 1.0000004, -0.0000004]), reachAt: () => [new Float32Array([1])] }, spec: { hp: 0, combos: { a: [0], b: [1] } }, node: 0, v: { acts: [{ kind: 'fold' }, { kind: 'call' }, { kind: 'raise', to: 300 }] } }, [], []);
ok(H2 && H2.labels[2] === 'Raise to 3.0bb' && H2.cs[2] === 0 && H2.cs[1] === 1, 'round-off clamped, unmatched raise labelled');
const H3 = PT.heroStrategy({ sol: { strategyAt: () => new Float32Array([0, 1]), reachAt: () => [new Float32Array([1])] }, spec: { hp: 0, combos: { a: [0], b: [1] } }, node: 0, v: { acts: [{ kind: 'fold' }, { kind: 'raise' }] } }, [], []);
ok(H3 && !/NaN/.test(H3.labels.join()), 'raise with no size has no NaN label');
const H4 = PT.heroStrategy({ sol: { strategyAt: () => new Float32Array([1, 1, 0, 0]), reachAt: () => [new Float32Array([1, 0.0005])] }, spec: { hp: 0, combos: { a: [0, 2], b: [1, 3] } }, node: 0, v: { acts: [{ kind: 'check' }, { kind: 'bet', to: 300 }] } }, [], []);
ok(H4 && H4.ids.length === 1, 'hands under 0.1% of the top reach are left off the grid');

// 3. saved hands never carry the strategy (slimD / packDec whitelist)
const app = fs.readFileSync(path.join(JS, 'app.js'), 'utf8');
const src = app.slice(app.indexOf('function slimD('), app.indexOf('function finishHand('));
const fx = new Function(src + '; return { slimD, packDec };')();
const d = { v: 'best', loss: 0, idx: 0, best: 0, potBB: 10, potRaw: 1000, toCall: 0, street: 3, ctx: 'x', hi: 0, facts: { log: '' },
  opts: [{ label: 'Check', kind: 'check', ev: 1, act: null, pf: 0, share: 0, R: 0 }], hs: { g: new Float32Array(169 * 2) }, rng: [{}] };
const p = fx.packDec(d), js = JSON.stringify(p);
ok(!('hs' in p) && !('hs' in p.g) && !/"hs"/.test(js), 'saved hand has no strategy grid');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
