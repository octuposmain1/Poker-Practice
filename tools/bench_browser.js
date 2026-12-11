/* Browser benchmark of the WebAssembly solvers, on the spots tests/t_cfr.js (rivers) and tests/t_wasm.js (turns) use.
   Run `node server.js`, open http://127.0.0.1:8080, paste this file into the developer console, then:

     await ptBench()                        pkg-mt with the app's thread count (pkg-st if the page is not isolated)
     await ptBench({ threads: 1 })          pkg-mt on one thread
     await ptBench({ mt: false })           pkg-st
     await ptBench({ turn: false })         rivers only (the turns take a few seconds each)

   Everything runs in a separate worker, as the app's engine worker does: each river decision is solved to 0.2% pot
   (riverDecision, as t_cfr §2), and each turn decision exactly (wasmTurn, as t_wasm §5). The result is logged as
   tables and returned. */
async function ptBench(opt) {
  opt = Object.assign({ mt: true, threads: 0, river: true, turn: true }, opt || {});
  const base = location.origin + '/';
  const body = `
const BASE = ${JSON.stringify(base)};
importScripts(...['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'wasm_solver'].map(f => BASE + 'js/' + f + '.js'));
PT.initStrategy();
/* the tests' spot generator (tests/lib/spots.js): the hero calls or checks until the street asked for */
function botStep(G) {
  const a = PT.stepAction(G); if (!a) return false;
  const L = PT.legal(G, a.i); let k = a.kind;
  if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
  PT.act(G, a.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0);
  return true;
}
function spotAt(street, seed, o) {
  PT.seed(seed);
  const G = PT.setupSpot(Object.assign({ mode: 'random', villainType: 'mix' }, o));
  let g = 0;
  while (!G.over && g++ < 400) {
    if (G.toAct === G.hero && G.phase !== 'script') {
      if (G.street === street) break;
      const L = PT.legal(G, G.hero); PT.act(G, G.hero, L.toCall ? 'call' : 'check', 0); continue;
    }
    if (!botStep(G)) { if (G.toAct === G.hero && G.phase !== 'script') continue; break; }
  }
  const start = street === 3 ? G.riverStart : G.streetStart;
  return !G.over && G.toAct === G.hero && G.street === street && start ? G : null;
}
const nLive = G => G.players.filter(p => !p.folded).length;
function spots(street, n, o, seed0, keep) {
  const out = [];
  for (let i = 0; out.length < n && i < n * 80; i++) { const G = spotAt(street, seed0 + i, typeof o === 'function' ? o(out.length) : o); if (G && keep(G)) out.push({ G, seed: seed0 + i }); }
  return out;
}
const sizesOf = E => E.opts.filter(o => o.kind === 'raise').map(o => o.to);
onmessage = async e => {
  const o = e.data;
  try {
    const st = await PT.wasmLoad({ base: BASE, mt: o.mt, threads: o.threads || undefined });
    if (!st.ready) { postMessage({ error: 'no WebAssembly: ' + (st.error || 'not loaded'), status: st }); return; }
    const warm = PT.wasmWarm();
    const out = { status: PT.wasmStatus(), warm, isolated: self.crossOriginIsolated, river: [], turn: [] };
    if (o.river) {
      const chip = spots(3, 12, k => ({ format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false }), 31000, G => nLive(G) === 2);
      const icm = spots(3, 8, { format: 'mtt', stage: 'bubble', tableSize: 9 }, 47000, G => nLive(G) === 2 && G.n === 4 && !!G.prizes);
      for (const s of chip.concat(icm)) {
        const G = s.G, E = PT.evaluate(G, G.hero);
        const D = PT.riverDecision(G, G.hero, 'base', sizesOf(E), { solve: { maxMs: 20000, maxIter: 8000, target: 0.002 } }), S = D.sol;
        out.river.push({ seed: s.seed, kind: G.prizes ? 'ICM' : 'chip', N: S.N, nodes: S.nodes, iters: S.iters, ms: +S.ms.toFixed(1), stop: S.stop, exploitPct: +(100 * S.exploitPct).toFixed(3), engine: S.engine });
      }
    }
    if (o.turn) {
      const turnOpt = k => (k < 4 ? { format: 'cash', tableSize: k % 2 ? 6 : 2, depth: [40, 100, 200][k % 3], stage: 'chip', ante: false } : { format: 'mtt', stage: 'bubble', tableSize: 9 });
      const list = spots(2, 6, turnOpt, 52000, G => nLive(G) === 2 && (G.prizes ? G.n === 4 : !G.prizes));
      for (const seed of [52006, 52004, 52000]) {
        const s = list.find(x => x.seed === seed); if (!s) continue;
        const G = s.G, E = PT.evaluate(G, G.hero), sp = PT.wasmTurnSpec(G, G.hero, 'base', sizesOf(E));
        const W = PT.wasmTurn(Object.assign({}, sp, { maxIter: 2000, maxMs: 1e9, target: 0.002 }));
        out.turn.push({ seed, N: W.N, nodes: W.nodes, riverCards: W.solved, iters: W.iters, ms: +W.ms.toFixed(0), stop: W.stop, exploitPct: +(100 * W.exploitPct).toFixed(3), MB: +(W.memory / 1048576).toFixed(0), engine: W.engine });
        W.free();
      }
    }
    postMessage(out);
  } catch (err) { postMessage({ error: String(err && err.stack || err) }); }
};`;
  const url = URL.createObjectURL(new Blob([body], { type: 'text/javascript' }));
  const w = new Worker(url);
  try {
    const r = await new Promise((res, rej) => { w.onmessage = e => res(e.data); w.onerror = e => rej(new Error(e.message || 'worker error')); w.postMessage(opt); });
    if (r.error) throw new Error(r.error);
    const st = r.status;
    console.log(`WebAssembly ${st.kind}${st.kind === 'mt' ? ` (${st.threads} threads)` : ''}, features ${st.features}, cross-origin isolated ${r.isolated}, warm-up ${r.warm && r.warm.toFixed(0)} ms`);
    if (r.river.length) {
      console.table(r.river);
      const ms = r.river.map(x => (x.stop === 'target' ? x.ms : Infinity)).sort((a, b) => a - b);
      console.log(`rivers to 0.2% pot: ${ms.filter(x => x < 60).length}/${ms.length} under 60 ms; median ${ms[ms.length >> 1]} ms, max ${ms[ms.length - 1]} ms`);
    }
    if (r.turn.length) console.table(r.turn);
    return r;
  } finally { w.terminate(); URL.revokeObjectURL(url); }
}
