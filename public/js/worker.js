/* Engine worker: runs PT.evaluate and its CFR solvers (river, flop/turn, push/fold) off the main thread.
   Messages in:  { type: 'evaluate', id, G, h, seed?, budget?, mode? }   evaluate the hero decision h of game state G
                                                         (budget: the heads-up solvers' limits; mode 'dcfr' | 'fast',
                                                         see PT.evaluate)
                 { type: 'custom', id, of, to, seed? }   add a custom raise to the evaluation answered for request `of`
                 { type: 'cancel', ids }                 drop queued requests (a running one finishes; its answer is ignored)
                 { type: 'drop' }                        forget the kept evaluation (new hand)
   Messages out: { type: 'ready', ms }                   engine loaded
                 { type: 'wasm', status }                the WebAssembly solver loaded, or failed to (PT.wasmStatus);
                                                         until then, and without it, the river solver runs in JS
                 { id, type: 'result', E, ms }           evaluation without its closures (E.ctx stays here)
                 { id, type: 'result', o, i, rows }      custom option, its index and its result row per assumption
                 { id, type: 'result', o, i, E }         the same after a solver re-solve: every row changed, so the whole
                                                         evaluation (without closures) comes back
                 { id, type: 'dropped' }                 superseded or cancelled before it ran
                 { id, type: 'error', code, message }    code 'stale' when `of` is not the kept evaluation
   Requests are handled in order; of several evaluate requests waiting at once, only the newest runs.
   After 'ready' the worker warms up in a few short steps (see warmUp); waiting requests go first. */
'use strict';
const T0 = performance.now();
importScripts('core.js', 'eqdata.js', 'strategy.js', 'game.js', 'river_cfr.js', 'street_cfr.js', 'cfvn_leaf.js', 'pushfold_cfr.js', 'preflop_data.js', 'evaluate.js', 'session.js', 'wasm_solver.js');
const PT = self.PT;
PT.initStrategy();
let cur = null; // { id, G, h, E }: the newest evaluation, kept for custom raise sizes
const queue = [];
let scheduled = false;
const strip = E => { const r = Object.assign({}, E); delete r.ctx; return r; };

self.onmessage = e => {
  queue.push(e.data);
  if (!scheduled) { scheduled = true; setTimeout(drain, 0); }
};
function drain() {
  scheduled = false;
  const msgs = queue.splice(0), cancelled = new Set();
  for (const m of msgs) if (m && m.type === 'cancel') for (const id of m.ids || []) cancelled.add(id);
  let last = -1;
  msgs.forEach((m, i) => { if (m && m.type === 'evaluate' && !cancelled.has(m.id)) last = i; });
  msgs.forEach((m, i) => {
    if (!m || m.type === 'cancel') return;
    if (m.type === 'drop') { cur = null; return; }
    if (cancelled.has(m.id) || (m.type === 'evaluate' && i !== last)) { self.postMessage({ id: m.id, type: 'dropped' }); return; }
    try { handle(m); } catch (err) { self.postMessage({ id: m.id, type: 'error', code: 'failed', message: String(err && err.message || err) }); }
  });
}
function handle(m) {
  if (m.type === 'evaluate') {
    if (m.seed != null) PT.seed(m.seed);
    const t0 = performance.now(), E = PT.evaluate(m.G, m.h, { budget: m.budget, mode: m.mode }), ms = performance.now() - t0;
    cur = { id: m.id, G: m.G, h: m.h, E };
    self.postMessage({ id: m.id, type: 'result', E: strip(E), ms });
  } else if (m.type === 'custom') {
    if (!cur || cur.id !== m.of) { self.postMessage({ id: m.id, type: 'error', code: 'stale', message: 'evaluation no longer kept' }); return; }
    if (m.seed != null) PT.seed(m.seed);
    const resolved = !!PT.SOLVED_METHODS[cur.E.method];
    const t0 = performance.now(), o = PT.evalCustom(cur.G, cur.h, cur.E, m.to), i = cur.E.opts.indexOf(o), ms = performance.now() - t0;
    if (resolved) { self.postMessage({ id: m.id, type: 'result', o, i, E: strip(cur.E), ms }); return; }
    const rows = {};
    for (const a of cur.E.asms) rows[a] = cur.E.res[a][i];
    self.postMessage({ id: m.id, type: 'result', o, i, rows, ms });
  } else self.postMessage({ id: m.id, type: 'error', code: 'unknown', message: 'unknown request ' + m.type });
}
self.postMessage({ type: 'ready', ms: performance.now() - T0 });

/* The WebAssembly solver (public/pkg-mt or pkg-st, one folder up): loaded in the background; requests that arrive
   meanwhile are solved in JS. Once loaded, a short solve lets the browser compile its hot code fully. (A worker always
   has self.location; the tests' stand-in for one does not, and keeps the JS solvers.) */
if (typeof PT.wasmLoad === 'function' && self.location && typeof URL === 'function') {
  PT.wasmLoad({ base: new URL('../', self.location.href).href })
    .then(st => { if (st.ready) { try { PT.wasmWarm(); } catch (e) { /* only saves time later */ } } self.postMessage({ type: 'wasm', status: PT.wasmStatus() }); })
    .catch(e => self.postMessage({ type: 'wasm', status: { ready: false, error: String(e && e.message || e) } }));
}

/* Warm-up. In a fresh worker the flop/turn precompute needs three to five calls before the JIT has fully compiled it
   (in Chrome the first takes about 60 ms, later ones 25 to 40), and the first solves pay for that and for the solver's
   own loops: the first flop grades took 115 to 155 ms against a median near 75. So once the engine is loaded the
   worker precomputes four scripted heads-up spots (three flops, one turn) and then grades a flop on a 30-iteration
   budget, one step per task. A request that arrives meanwhile goes first: a step that finds one waiting puts itself
   behind it. Each step puts back what it touched: the random generator's state and any precompute it added to the
   cache (a request's entries stay). Nothing is kept or sent. session.js is loaded for this alone (it builds the hands). */
const WARM = {
  seed: 7,
  spots: [['cbetIP', 1], ['cbetOOP', 1], ['vsCbet', 1], ['turnBarrel', 2]], // [situation, street]
  budget: { maxMs: 150, maxIter: 30, minIter: 0, lockMinIter: 0 }             // the graded flop: 30 iterations, at most 150 ms
};
let warm = null; // once finished: { ms (busy time), steps, hands (spots built), method (of the graded flop, null if none) }
function warmHand(sit, street, seed) {
  for (let t = 0; t < 20; t++) {
    PT.seed(seed + t);
    const G = PT.setupSpot({ mode: 'spot', sit, format: 'cash', tableSize: 6, depth: 100, stage: 'chip', ante: false, villainType: 'reg' });
    for (let g = 0; g < 80 && !G.over && !(G.toAct === G.hero && G.phase !== 'script'); g++) {
      const a = PT.stepAction(G); if (!a) break;
      const L = PT.legal(G, a.i); let k = a.kind;
      if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
      PT.act(G, a.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0);
    }
    if (!G.over && G.toAct === G.hero && G.street === street && G.streetStart && G.players.filter(p => !p.folded).length === 2) return G;
  }
  return null;
}
function warmUp() {
  if (!PT.setupSpot || !PT.streetSpec) return;
  const hands = [], n = WARM.spots.length + 1;
  let i = 0, busy = 0, method = null;
  const step = () => {
    if (queue.length) { setTimeout(step, 0); return; } // a request is waiting: its drain is already scheduled, so this runs after it
    const t0 = performance.now(), keep = PT.rngState(), had = new Set(PT.streetCache.keys());
    try {
      if (i < WARM.spots.length) {
        const [sit, street] = WARM.spots[i], H = warmHand(sit, street, WARM.seed + 100 * i);
        // a structured clone, as a request's state arrives through postMessage
        const G = H && (typeof structuredClone === 'function' ? structuredClone(H) : H);
        if (G) { hands.push(G); PT.streetSpec(G, G.hero, 'base', [], false, false, {}); }
      } else {
        const G = hands.find(x => x.street === 1);
        if (G) method = PT.evaluate(G, G.hero, { budget: WARM.budget }).method;
      }
    } catch (err) { /* the warm-up only saves time later; if a step fails nothing else changes */ }
    PT.seed(keep);
    for (const k of PT.streetCache.keys()) if (!had.has(k)) PT.streetCache.delete(k);
    busy += performance.now() - t0;
    if (++i < n) setTimeout(step, 0); else warm = { ms: busy, steps: n, hands: hands.length, method };
  };
  setTimeout(step, 0);
}
warmUp();
