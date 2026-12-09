/* Main-thread client for the engine worker (worker.js). Global: SOLVER.
   SOLVER.evaluate(G, h, { seed, budget, mode })
                                → Promise<E>: E as PT.evaluate returns it, plus E.remote (request id, when the
                                  worker answered), E.where ('worker' | 'main') and E.ms (compute time).
                                  budget: the heads-up solvers' limits; mode: 'dcfr' (default) or 'fast'
                                  (the one-step lookahead on every street), as PT.evaluate takes them.
   SOLVER.custom(E, G, h, to)   → Promise<option>: adds a custom raise size to E (in the worker that holds E's
                                  closures, or on the main thread), exactly as PT.evalCustom does. Where a heads-up
                                  solver graded the spot it re-solves with the new size, so every row of E is replaced.
   SOLVER.cancel()              → every pending request settles with a StaleError; their answers are ignored.
   SOLVER.status()              → { mode, initMs, error, isolated, sab, wasm }: wasm is the worker's WebAssembly solver
                                  status once it has tried to load one (PT.wasmStatus), else null.
   SOLVER.onchange = fn(mode)   called when the mode or the WebAssembly status changes.
   SOLVER.deep(G, h, { extra }) → Promise<{ E, fail, ms }>: the deep grade of a heads-up turn or river (PT.evaluate
                                  with deep), from a second worker (worker.js?role=deep) started on first use, so the
                                  engine worker stays free for the quick grades meanwhile. E: the deep evaluation (null
                                  with fail: why there is none). extra: custom raise sizes to include. The promise has
                                  cancel(): it then settles with a StaleError. It rejects if the deep worker breaks.
                                  Only with a working engine worker: deepOK() says whether deep grades can be asked for.
   SOLVER.cancel() leaves deep requests alone: they grade decisions already made.
   Without Workers (file://, old browsers, a worker that fails to start or crashes) everything runs on the main thread. */
(function (root) {
'use strict';
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const stale = () => Object.assign(new Error('superseded'), { name: 'StaleError' });

function make(opts) {
  opts = opts || {};
  const PT = opts.PT || root.PT;
  const WorkerC = 'Worker' in opts ? opts.Worker : (typeof root.Worker === 'function' ? root.Worker : null);
  const url = opts.url || 'js/worker.js', startMs = opts.startTimeout || 10000;
  const S = { mode: 'main', w: null, seq: 0, pending: new Map(), gen: 0, initMs: null, error: null, onchange: null, wasm: null };
  let readyT = 0;

  function setMode(m, why) { S.mode = m; if (why) S.error = why; if (typeof S.onchange === 'function') S.onchange(S.mode); }
  function start() {
    if (!WorkerC || opts.forceMain) return setMode('main', WorkerC ? null : 'Workers are not available');
    try { S.w = new WorkerC(url); } catch (e) { return setMode('main', 'worker failed to start: ' + (e && e.message || e)); }
    setMode('starting');
    S.w.onmessage = e => onMsg(e.data || {});
    S.w.onerror = e => { if (e && e.preventDefault) e.preventDefault(); broken('worker error: ' + (e && e.message || 'unknown')); };
    S.w.onmessageerror = () => broken('worker message could not be read');
    readyT = setTimeout(() => { if (S.mode === 'starting') broken('worker did not start in time'); }, startMs);
  }
  /* The worker is unusable: stop it and answer everything still pending on the main thread */
  function broken(why) {
    clearTimeout(readyT);
    if (S.w) { try { S.w.terminate(); } catch (e) { /* gone */ } S.w = null; }
    setMode('main', why);
    if (typeof console !== 'undefined') console.warn('Engine runs on the main thread:', why);
    const left = [...S.pending.values()]; S.pending.clear();
    for (const p of left) runLocal(p);
  }
  function onMsg(m) {
    if (m.type === 'ready') { clearTimeout(readyT); S.initMs = m.ms; if (S.mode === 'starting') setMode('worker'); return; }
    if (m.type === 'wasm') { S.wasm = m.status || null; if (typeof S.onchange === 'function') S.onchange(S.mode); return; }
    const p = S.pending.get(m.id);
    if (!p) return; // cancelled: its answer is ignored
    S.pending.delete(m.id);
    if (m.type === 'dropped') return p.reject(stale());
    if (m.type === 'error') { S.error = m.message; return runLocal(p); } // this request only; the worker stays
    if (p.kind === 'evaluate') {
      const E = m.E; E.remote = m.id; E.where = 'worker'; E.ms = m.ms; E.rt = now() - p.t0;
      return p.resolve(E);
    }
    // custom: the same option may have been added meanwhile (two quick clicks)
    const E = p.E, have = E.opts.find(x => x.kind === 'raise' && x.to === m.o.to);
    if (m.E) { adopt(E, m.E); return p.resolve(E.opts.find(x => x.kind === 'raise' && x.to === m.o.to)); }
    if (have) return p.resolve(have);
    E.opts.push(m.o); for (const a of E.asms) E.res[a].push(m.rows[a]);
    p.resolve(m.o);
  }
  /* A solver re-solve changed every row: take the new evaluation's options and rows (E keeps its identity) */
  const ADOPT = ['opts', 'res', 'asms', 'method', 'expl', 'eqNow', 'eqAct', 'cfr', 'look', 'lookAsms', 'lookEq', 'lookEqAct', 'budget', 'mode'];
  const solved = E => !!(PT.SOLVED_METHODS && PT.SOLVED_METHODS[E.method]);
  function adopt(E, F) { for (const k of ADOPT) if (k in F) E[k] = F[k]; }
  /* Main-thread path, for one request */
  function runLocal(p) {
    const g = S.gen;
    setTimeout(() => {
      if (g !== S.gen) return p.reject(stale());
      try {
        if (p.kind === 'evaluate') {
          if (p.seed != null) PT.seed(p.seed);
          const t0 = now(), E = PT.evaluate(p.G, p.h, { budget: p.budget, mode: p.mode }); E.where = 'main'; E.ms = now() - t0; E.rt = now() - p.t0;
          return p.resolve(E);
        }
        p.resolve(localCustom(p.E, p.G, p.h, p.to, p.seed));
      } catch (e) { p.reject(e); }
    }, 0);
  }
  /* A custom size for an evaluation whose closures live in a worker that no longer has it: evaluate the spot again
     here and copy the new option's rows across. Preflop results are identical; postflop ones sample runouts, so
     the copied rows can differ from the worker's by sampling noise (a few hundredths of a big blind). */
  function localCustom(E, G, h, to, seed) {
    if (E.ctx) return PT.evalCustom(G, h, E, to);
    if (seed != null) PT.seed(seed);
    const L = PT.evaluate(G, h, { budget: E.budget, mode: E.mode });
    // a solver's evaluation: the custom size joins the solver's tree, so it is re-solved with E's options and all rows change
    if (solved(E)) for (const x of E.opts) if (x.custom && !L.opts.some(y => y.key === x.key)) PT.evalCustom(G, h, L, x.to);
    const o = PT.evalCustom(G, h, L, to), i = L.opts.indexOf(o);
    if (solved(E) || solved(L)) { delete L.ctx; adopt(E, L); return E.opts.find(x => x.kind === 'raise' && x.to === o.to); }
    const have = E.opts.find(x => x.kind === 'raise' && x.to === o.to);
    if (have) return have;
    E.opts.push(o); for (const a of E.asms) E.res[a].push(L.res[a][i]);
    return o;
  }
  function request(p) {
    return new Promise((resolve, reject) => {
      Object.assign(p, { resolve, reject, t0: now() });
      if (S.mode === 'main' || !S.w) return runLocal(p);
      const id = ++S.seq;
      const msg = p.kind === 'evaluate' ? { type: 'evaluate', id, G: p.G, h: p.h, seed: p.seed, budget: p.budget, mode: p.mode } : { type: 'custom', id, of: p.E.remote, to: p.to, seed: p.seed };
      try { S.w.postMessage(msg); } catch (e) { S.error = 'could not send the spot to the worker: ' + (e && e.message || e); return runLocal(p); }
      S.pending.set(id, p);
    });
  }
  function evaluate(G, h, o) { return request({ kind: 'evaluate', G, h, seed: o && o.seed, budget: o && o.budget, mode: o && o.mode }); }
  function custom(E, G, h, to, o) {
    const L = PT.legal(G, h), t = Math.max(L.minTo, Math.min(L.maxTo, Math.round(to)));
    const have = E.opts.find(x => x.kind === 'raise' && x.to === t);
    if (have) return Promise.resolve(have);
    if (E.ctx) { try { return Promise.resolve(PT.evalCustom(G, h, E, t)); } catch (e) { return Promise.reject(e); } }
    return request({ kind: 'custom', E, G, h, to: t, seed: o && o.seed });
  }
  function cancel() {
    S.gen++;
    const ids = [...S.pending.keys()], left = [...S.pending.values()];
    S.pending.clear();
    if (S.w) { try { S.w.postMessage({ type: 'cancel', ids }); S.w.postMessage({ type: 'drop' }); } catch (e) { /* worker gone */ } }
    for (const p of left) p.reject(stale());
  }
  /* ---------- the deep worker ---------- */
  const D = { w: null, mode: 'off', error: null, wasm: null, pending: new Map(), seq: 0, t: 0 };
  const deepOK = () => S.mode === 'worker' && D.mode !== 'broken' && !!WorkerC;
  function deepStart() {
    if (D.w || D.mode === 'broken') return;
    try { D.w = new WorkerC(url + (url.indexOf('?') < 0 ? '?' : '&') + 'role=deep'); } catch (e) { return deepBroken('deep worker failed to start: ' + (e && e.message || e)); }
    D.mode = 'starting';
    D.w.onmessage = e => deepMsg(e.data || {});
    D.w.onerror = e => { if (e && e.preventDefault) e.preventDefault(); deepBroken('deep worker error: ' + (e && e.message || 'unknown')); };
    D.w.onmessageerror = () => deepBroken('deep worker message could not be read');
    D.t = setTimeout(() => { if (D.mode === 'starting') deepBroken('deep worker did not start in time'); }, startMs);
  }
  function deepBroken(why) {
    clearTimeout(D.t);
    if (D.w) { try { D.w.terminate(); } catch (e) { /* gone */ } D.w = null; }
    D.mode = 'broken'; D.error = why;
    if (typeof console !== 'undefined') console.warn('No deep grades:', why);
    const left = [...D.pending.values()]; D.pending.clear();
    for (const p of left) p.reject(new Error(why));
    if (typeof S.onchange === 'function') S.onchange(S.mode);
  }
  function deepMsg(m) {
    if (m.type === 'ready') { clearTimeout(D.t); D.mode = 'ready'; return; }
    if (m.type === 'wasm') { D.wasm = m.status || null; if (typeof S.onchange === 'function') S.onchange(S.mode); return; }
    const p = D.pending.get(m.id);
    if (!p) return;
    D.pending.delete(m.id);
    if (m.type === 'dropped') return p.reject(stale());
    if (m.type === 'error') return p.reject(new Error(m.message || 'deep grade failed'));
    if (m.E) { m.E.where = 'worker'; m.E.ms = m.ms; m.E.rt = now() - p.t0; }
    p.resolve({ E: m.E || null, fail: m.fail || null, ms: m.ms });
  }
  function deep(G, h, o) {
    let id = 0;
    const pr = new Promise((resolve, reject) => {
      if (!deepOK()) return reject(new Error(D.error || 'deep grades need the engine worker'));
      deepStart();
      if (!D.w) return reject(new Error(D.error || 'no deep worker'));
      id = ++D.seq;
      const p = { resolve, reject, t0: now() };
      try { D.w.postMessage({ type: 'deep', id, G, h, extra: (o && o.extra) || [] }); } catch (e) { return reject(new Error('could not send the spot to the deep worker: ' + (e && e.message || e))); }
      D.pending.set(id, p);
    });
    pr.cancel = () => {
      const p = D.pending.get(id);
      if (!p) return;
      D.pending.delete(id);
      if (D.w) { try { D.w.postMessage({ type: 'cancel', ids: [id] }); } catch (e) { /* worker gone */ } }
      p.reject(stale());
    };
    return pr;
  }
  function status() {
    return {
      mode: S.mode, initMs: S.initMs, error: S.error, wasm: S.wasm,
      isolated: typeof root.crossOriginIsolated === 'boolean' ? root.crossOriginIsolated : false,
      sab: typeof root.SharedArrayBuffer === 'function',
      deep: { mode: D.mode, error: D.error, wasm: D.wasm, pending: D.pending.size }
    };
  }
  start();
  return Object.assign(S, { evaluate, custom, cancel, status, start, broken, deep, deepOK });
}

root.SOLVER_make = make;
if (root.PT && typeof root.document !== 'undefined') root.SOLVER = make();
})(typeof window !== 'undefined' ? window : globalThis);
