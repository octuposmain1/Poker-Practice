/* Phase-2 checks: standalone hosting, storage, worker and coach.
   Usage: node tests/t_phase2.js [sections: all | comma list of 1-5]
     1 dev server: isolation headers on every route, MIME types, HEAD, traversal, method, coach mount
     2 storage (IndexedDB mock): migration, reload, newer-wins merge, sync, star index, fallbacks, failures
     3 engine worker: protocol, seeded results identical to the main thread, custom sizes, drop/stale, cancel, fallback
     4 coach: SSE parsing, proxy / OpenAI-compatible streaming, JSON, error codes, key storage, abort
     5 page: only same-origin resources, script order, hosting configs, no hardcoded keys
   Exit code 1 if anything fails. */
'use strict';
const path = require('path'), fs = require('fs'), vm = require('vm'), http = require('http');
const ROOT = path.resolve(__dirname, '..'), PUB = path.join(ROOT, 'public'), JS = path.join(PUB, 'js');
const SECT = process.argv[2] && process.argv[2] !== 'all' ? new Set(process.argv[2].split(',')) : null;
const want = k => !SECT || SECT.has(String(k));
const { createIDB, createStorage } = require('./lib/idb_mock.js');
let pass = 0, fail = 0; const failed = [];
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else { fail++; failed.push(msg); } }
const T0 = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* engine in its own context (like a page or a worker) */
function engine() {
  const ctx = { console, performance, structuredClone, atob, Buffer, setTimeout, clearTimeout };
  ctx.globalThis = ctx; vm.createContext(ctx);
  for (const f of ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs']) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
  ctx.PT.initStrategy();
  return ctx.PT;
}
/* worker.js in a context with self / importScripts / postMessage, posting answers back asynchronously */
function workerCtx(onOut) {
  const ctx = { console, performance, structuredClone, atob, Buffer, setTimeout, clearTimeout };
  ctx.globalThis = ctx; ctx.self = ctx;
  ctx.postMessage = m => { const c = structuredClone(m); setTimeout(() => onOut(c), 0); };
  ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f }); };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(JS, 'worker.js'), 'utf8'), ctx, { filename: 'worker.js' });
  return ctx;
}
class FakeWorker {
  constructor(url) {
    FakeWorker.made++;
    if (FakeWorker.throwOnCreate) throw new Error('blocked');
    this.url = url; this.dead = false; this.sent = [];
    this.ctx = workerCtx(m => { if (!this.dead && this.onmessage) this.onmessage({ data: m }); });
  }
  postMessage(m) { if (this.dead) return; const c = structuredClone(m); this.sent.push(c.type); setTimeout(() => { if (!this.dead) this.ctx.onmessage({ data: c }); }, 0); }
  terminate() { this.dead = true; }
}
FakeWorker.made = 0;
const cleanE = E => JSON.stringify(E, (k, v) => (k === 'ctx' || k === 'ms' || k === 'rt' || k === 'remote' || k === 'where' ? undefined : v));
function heroSpot(PT, i) {
  PT.seed(1000 + i);
  const G = PT.setupSpot({ mode: 'random', format: i % 2 ? 'cash' : 'mtt', tableSize: [2, 6, 9][i % 3], depth: [40, 100, 200][(i >> 1) % 3], stage: ['chip', 'bubble', 'final'][(i >> 2) % 3], villainType: 'mix', ante: i % 2 === 0 });
  let g = 0;
  while (!G.over && g++ < 200) {
    if (G.toAct === G.hero && G.phase !== 'script') break;
    const a = PT.stepAction(G); if (!a) break;
    const L = PT.legal(G, a.i); let k = a.kind;
    if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
    PT.act(G, a.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0);
  }
  return !G.over && G.toAct === G.hero ? G : null;
}
/* hero spots on every street: random deals, then checked/called down to reach later streets */
function spots(PT, n) {
  const out = [], by = [0, 0, 0, 0];
  for (let i = 0; out.length < n && i < n * 6; i++) {
    const G = heroSpot(PT, i); if (!G) continue;
    const goal = i % 4; // 0 as dealt; 1-3 walk on to the flop, turn or river: hero checks or calls, the bots play on
    if (goal && G.street < goal) {
      let g = 0;
      while (!G.over && G.street < goal && g++ < 120) {
        if (G.toAct === G.hero) { const L = PT.legal(G, G.hero); PT.act(G, G.hero, L.toCall ? 'call' : 'check', 0); continue; }
        const a = PT.stepAction(G); if (!a) break; const L = PT.legal(G, a.i); let k = a.kind;
        if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
        PT.act(G, a.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0);
      }
      while (!G.over && G.toAct !== G.hero && g++ < 200) { const a = PT.stepAction(G); if (!a) break; const L = PT.legal(G, a.i); let k = a.kind; if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check'; PT.act(G, a.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0); }
      if (G.over || G.toAct !== G.hero || G.players[G.hero].folded) continue;
    }
    out.push(G); by[G.street]++;
  }
  return { list: out, by };
}

(async () => {
/* ---------- 1. dev server ---------- */
if (want(1)) {
  const { createServer, MIME, HEADERS } = require(path.join(ROOT, 'server.js'));
  const srv = createServer(); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const get = (p, m = 'GET', body) => new Promise(r => { const q = http.request({ host: '127.0.0.1', port, path: p, method: m, headers: body ? { 'Content-Type': 'application/json' } : {} }, res => { let b = ''; res.on('data', d => b += d); res.on('end', () => r({ c: res.statusCode, h: res.headers, b })); }); if (body) q.write(body); q.end(); });
  const iso = h => h['cross-origin-opener-policy'] === 'same-origin' && h['cross-origin-embedder-policy'] === 'require-corp' && h['cross-origin-resource-policy'] === 'same-origin';
  const a = await get('/');
  ok(a.c === 200 && /text\/html/.test(a.h['content-type']) && /Calculated/.test(a.b), `1 / serves index.html (${a.c}, ${a.h['content-type']})`);
  const files = ['/index.html', '/js/core.js', '/js/worker.js', '/js/storage.js', '/js/coach.js', '/js/solver.js', '/_headers', '/nope.txt', '/js/'];
  const res = await Promise.all(files.map(f => get(f)));
  ok(res.every(r => iso(r.h)), `1 COOP/COEP/CORP on every route, 404s included: ${files.map((f, i) => f + ' ' + res[i].c).join(', ')}`);
  ok(/javascript/.test(res[1].h['content-type']) && /javascript/.test(res[2].h['content-type']), `1 js served as ${res[1].h['content-type']}`);
  ok(MIME['.wasm'] === 'application/wasm' && MIME['.woff2'] === 'font/woff2' && MIME['.mjs'].startsWith('text/javascript') && MIME['.json'].startsWith('application/json'), '1 MIME table: wasm, woff2, mjs, json');
  const hd = await get('/js/core.js', 'HEAD');
  ok(hd.c === 200 && hd.b.length === 0 && +hd.h['content-length'] === fs.statSync(path.join(JS, 'core.js')).size, `1 HEAD: 200, no body, content-length ${hd.h['content-length']}`);
  const bad = ['/../server.js', '/%2e%2e/server.js', '/js/..%2f..%2fserver.js', '/..%5cserver.js', '/%00', '/%E0%A4%A'];
  const br = await Promise.all(bad.map(p => get(p)));
  ok(br.every(r => r.c === 404 || r.c === 400) && br.every(r => !/createServer/.test(r.b)), `1 traversal and bad paths refused: ${bad.map((p, i) => p + ' ' + br[i].c).join(', ')}`);
  ok((await get('/', 'POST')).c === 405 && (await get('/', 'DELETE')).c === 405, '1 POST / DELETE → 405');
  ok(Object.keys(HEADERS).length >= 3, '1 headers exported for reuse');
  srv.close();

  // coach mount: server.js forwards /api/coach to examples/coach-proxy.js when COACH_BASE_URL is set
  const seen = [];
  const up = http.createServer((req, rs) => {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization || '', body: JSON.parse(b) });
      rs.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const parts = ['Fold ', 'is ', 'best.'];
      parts.forEach((t, i) => rs.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`));
      rs.end('data: [DONE]\n\n');
    });
  });
  await new Promise(r => up.listen(0, '127.0.0.1', r));
  process.env.COACH_BASE_URL = `http://127.0.0.1:${up.address().port}/v1/`; process.env.COACH_MODEL = 'test-model'; process.env.COACH_API_KEY = 'server-side-key';
  delete require.cache[require.resolve(path.join(ROOT, 'server.js'))];
  const s2 = require(path.join(ROOT, 'server.js')).createServer(); await new Promise(r => s2.listen(0, '127.0.0.1', r));
  const p2 = s2.address().port;
  const post = (p, body) => new Promise(r => { const q = http.request({ host: '127.0.0.1', port: p2, path: p, method: 'POST', headers: { 'Content-Type': 'application/json' } }, rs => { let b = ''; rs.on('data', d => b += d); rs.on('end', () => r({ c: rs.statusCode, h: rs.headers, b })); }); q.end(body); });
  const cr = await post('/api/coach', JSON.stringify({ prompt: 'Explain', level: 'beginner' }));
  const texts = [...cr.b.matchAll(/^data: (.*)$/gm)].map(m => m[1]).filter(x => x !== '[DONE]').map(x => JSON.parse(x).text).join('');
  ok(cr.c === 200 && /text\/event-stream/.test(cr.h['content-type']) && texts === 'Fold is best.' && /data: \[DONE\]/.test(cr.b) && iso(cr.h), `1 /api/coach streams SSE {text} deltas: "${texts}", isolation headers kept`);
  ok(seen[0] && seen[0].url === '/v1/chat/completions' && seen[0].auth === 'Bearer server-side-key' && seen[0].body.model === 'test-model' && seen[0].body.stream === true && seen[0].body.messages[1].content === 'Explain', '1 proxy calls <base>/chat/completions with the server-side key, model and prompt');
  const e1 = await post('/api/coach', '{bad json'), e2 = await post('/api/coach', JSON.stringify({ level: 'x' }));
  ok(e1.c === 400 && e2.c === 400, `1 proxy rejects bad JSON (${e1.c}) and a missing prompt (${e2.c})`);
  s2.close(); up.close();
  delete process.env.COACH_BASE_URL; delete process.env.COACH_MODEL; delete process.env.COACH_API_KEY;
}

/* ---------- 2. storage ---------- */
if (want(2)) {
  require(path.join(JS, 'storage.js'));
  const make = globalThis.PDS.make;
  const hand = (id, t, extra) => Object.assign({ id, t, mode: 'random', star: false, note: '', dec: [{ v: 'best', loss: 0 }], cards: 'AhKd' }, extra);
  const run = (id, t, extra) => Object.assign({ typ: 'run', id, t, kind: 'cash', status: 'live', hands: 3 }, extra);
  const H = Array.from({ length: 420 }, (_, i) => hand('h' + i, 1e12 - i * 1000, i === 7 ? { star: true } : i % 50 === 0 ? { run: 'r1', mode: 'cash' } : {}));
  const R = [run('r1', 1e12), run('r2', 1e12 - 5)];

  // a: first load moves localStorage into IndexedDB, keeps a renamed copy, sets the marker
  let ls = createStorage(), idb = createIDB();
  ls.setItem('pdt-history', JSON.stringify(H)); ls.setItem('pdt-runs', JSON.stringify(R));
  let P = make({ indexedDB: idb, localStorage: ls });
  ok(P.mode === 'opening' && !P.marked && P.bootList('pdt-history').length === 420, '2 before init: opening, not marked, boot list from localStorage (420)');
  let r = await P.init();
  ok(r.mode === 'idb' && r.hands.length === 420 && r.runs.length === 2 && r.migrated && r.migrated.hands === 420, `2 migration: mode ${r.mode}, ${r.hands.length} hands, ${r.runs.length} runs, migrated ${JSON.stringify(r.migrated && { h: r.migrated.hands, r: r.migrated.runs })}`);
  ok(ls.getItem('pdt-history') === null && ls.getItem('pdt-runs') === null && JSON.parse(ls.getItem('pdt-history-migrated')).length === 420 && ls.getItem('pdt-store') === 'idb', '2 localStorage keys renamed to *-migrated, marker pdt-store=idb');
  ok(JSON.stringify(r.hands.map(x => x.id)) === JSON.stringify(H.map(x => x.id)) && r.hands.every(x => !('_s' in x)) && r.hands[7].star === true, '2 every hand back in order, starred flag intact, no _s field leaks out');
  const st = idb.dbs.get('pdt-db').stores, hs = st.get('hands');
  ok([...hs.indexes.keys()].join() === 't,run,mode,star' && [...st.get('runs').indexes.keys()].join() === 't' && st.has('meta'), `2 schema: hands indexes ${[...hs.indexes.keys()]}, runs index t, meta store`);
  const starred = [...hs.rows.values()].filter(x => x._s === 1).map(x => x.id), meta = st.get('meta').rows;
  ok(starred.join() === 'h7' && meta.get('schema').v === 1 && meta.get('migration').v.hands === 420, `2 star index holds only starred hands (${starred}), meta schema v1 + migration record`);
  ok(r.hands.length > 300, `2 no 300-hand cap with IndexedDB (${r.hands.length} kept)`);

  // b: reload: the marker means the boot list is empty and everything comes from IndexedDB
  P = make({ indexedDB: idb, localStorage: ls });
  ok(P.marked && P.bootList('pdt-history').length === 0, '2 reload: marked, boot list empty (no stale localStorage copy shown)');
  r = await P.init();
  ok(r.mode === 'idb' && r.hands.length === 420 && !r.migrated, `2 reload loads ${r.hands.length} hands from IndexedDB, no second migration`);

  // c: put / sync: a star toggle, a delete, a new hand, a run update
  const L = r.hands.slice(); L[3].star = true; L[3].ed = 2e12; P.put(L[3]);
  const gone = L.splice(10, 2); L.unshift(hand('new1', 2e12)); await P.sync('hands', L);
  const rr = r.runs.find(x => x.id === 'r1'); rr.hands = 9; await P.put(rr);
  r = await make({ indexedDB: idb, localStorage: ls }).init();
  ok(r.hands.length === 419 && r.hands[0].id === 'new1' && !r.hands.some(x => gone.some(g => g.id === x.id)) && r.hands.find(x => x.id === L[4].id).star === true, `2 sync: deletes (${gone.map(x => x.id)}), adds (new1), put keeps the edit (star on ${L[4].id})`);
  ok(r.runs.find(x => x.id === 'r1').hands === 9 && [...st.get('hands').rows.values()].filter(x => x._s).length === 2, '2 run update saved; star index follows the star toggle (2 starred)');

  // d: a later localStorage copy (written in a fallback visit) merges in: newer wins, older loses
  ls.setItem('pdt-history', JSON.stringify([hand('h20', 1e12 - 20000, { note: 'newer', ed: 3e12 }), hand('h21', 1e12 - 21000, { note: 'older', ed: 1 }), hand('only-ls', 5)]));
  r = await make({ indexedDB: idb, localStorage: ls }).init();
  const h20 = r.hands.find(x => x.id === 'h20'), h21 = r.hands.find(x => x.id === 'h21');
  ok(h20.note === 'newer' && h21.note === '' && r.hands.some(x => x.id === 'only-ls') && ls.getItem('pdt-history') === null, '2 leftover localStorage merges in: newer edit wins, older edit loses, new id added, key renamed');

  // e: writes made while the database is opening wait for the migration and then win
  ls = createStorage(); idb = createIDB();
  ls.setItem('pdt-history', JSON.stringify([hand('a', 10), hand('b', 9)]));
  P = make({ indexedDB: idb, localStorage: ls });
  const early = hand('a', 10, { note: 'typed while loading', ed: 99 }); P.put(early);
  r = await P.init(); await P.settle();
  r = await make({ indexedDB: idb, localStorage: ls }).init();
  ok(r.hands.find(x => x.id === 'a').note === 'typed while loading', '2 a write queued while opening lands after the migration (newer copy kept)');

  // f: no IndexedDB → localStorage; after a migration, the renamed copy is the fallback
  ls = createStorage(); ls.setItem('pdt-history', JSON.stringify([hand('x', 1)]));
  P = make({ indexedDB: null, localStorage: ls }); r = await P.init();
  ok(P.mode === 'local' && r.mode === 'local' && r.hands.length === 1 && P.uses() === false && /no IndexedDB/.test(P.label()), `2 no IndexedDB: local mode, ${r.hands.length} hand from localStorage, label "${P.label()}"`);
  ls = createStorage(); ls.setItem('pdt-store', 'idb'); ls.setItem('pdt-history-migrated', JSON.stringify([hand('m1', 1), hand('m2', 2)]));
  P = make({ indexedDB: null, localStorage: ls });
  ok(P.bootList('pdt-history').length === 2, '2 marked but IndexedDB gone: boot list falls back to the *-migrated copy (2)');
  P = make({ indexedDB: createIDB({ openThrows: true }), localStorage: ls }); r = await P.init();
  ok(r.mode === 'local' && r.hands.length === 2 && /failed to open/.test(P.label()), `2 open throws: local mode with the migrated copy (${r.hands.length}), label "${P.label()}"`);
  P = make({ indexedDB: createIDB({ openFails: true }), localStorage: ls }); r = await P.init();
  ok(r.mode === 'local' && r.hands.length === 2, '2 open fails (error event): local mode');

  // g: a migration that does not verify leaves localStorage untouched
  ls = createStorage(); ls.setItem('pdt-history', JSON.stringify([hand('k1', 1), hand('k2', 2)]));
  P = make({ indexedDB: createIDB({ dropPutsFor: new Set(['k2']) }), localStorage: ls }); r = await P.init();
  ok(r.mode === 'local' && ls.getItem('pdt-history') !== null && ls.getItem('pdt-history-migrated') === null && ls.getItem('pdt-store') === null && r.hands.length === 2, '2 unverified migration (a lost write): stays on localStorage, nothing renamed, no marker');

  // h: a failing commit reports through onerror and keeps the app running
  ls = createStorage(); const idbF = createIDB();
  P = make({ indexedDB: idbF, localStorage: ls }); await P.init();
  let reported = 0; P.onerror = () => reported++;
  idbF.opts.failCommit = true; await P.put(hand('q', 1)); idbF.opts.failCommit = false;
  ok(reported === 1 && P.mode === 'idb', `2 failed commit: onerror called once (${reported}), still in IndexedDB mode`);

  // i: two tabs: one tab's sync never deletes what only the other tab knows about
  ls = createStorage(); const idb2 = createIDB();
  const A = make({ indexedDB: idb2, localStorage: ls }), B = make({ indexedDB: idb2, localStorage: ls });
  await A.init(); await B.init();
  const la = [hand('t1', 3)], lb = [hand('t2', 4)];
  await A.sync('hands', la); await B.sync('hands', lb); la.length = 0; la.push(hand('t3', 5)); await A.sync('hands', la);
  r = await make({ indexedDB: idb2, localStorage: ls }).init();
  ok(r.hands.map(x => x.id).sort().join() === 't2,t3', `2 two tabs: tab A deleting its own hand leaves tab B's (${r.hands.map(x => x.id).sort()})`);
}

/* ---------- 3. engine worker ---------- */
if (want(3)) {
  const PT = engine();
  const { list, by } = spots(PT, 24);
  // raw protocol
  const out = [];
  const W = workerCtx(m => out.push(m));
  await sleep(5);
  ok(out[0] && out[0].type === 'ready' && out[0].ms > 0, `3 worker loads the engine and reports ready (${out[0] && out[0].ms.toFixed(1)} ms)`);
  out.length = 0;
  /* The heads-up river solver stops on a clock by default, so two threads can run different iteration counts. Parity
     needs an iteration-capped budget on both sides (the app passes none and gets the 120 ms default). */
  const DET = { maxMs: 1e9, lockMs: 1e9, maxIter: 50 };
  let same = 0, maxMs = 0, river = 0;
  for (let i = 0; i < list.length; i++) {
    const G = list[i], C = structuredClone(G);
    W.onmessage({ data: { type: 'evaluate', id: i + 1, G: C, h: C.hero, seed: 77 + i, budget: DET } });
    await sleep(0); await sleep(0);
    while (!out.some(m => m.id === i + 1)) await sleep(1);
    const m = out.find(x => x.id === i + 1);
    PT.seed(77 + i); const E = PT.evaluate(G, G.hero, { budget: DET });
    if (m.type === 'result' && cleanE(m.E) === cleanE(E) && !('ctx' in m.E)) same++;
    if (E.method === 'River CFR') river++;
    maxMs = Math.max(maxMs, m.ms);
  }
  ok(same === list.length && river > 0, `3 seeded worker results identical to the main thread: ${same}/${list.length} spots (by street ${by.join('/')}; ${river} heads-up river spots solved by River CFR), slowest ${maxMs.toFixed(1)} ms`);
  // custom size on the kept evaluation vs evalCustom on the main thread
  const G = list.find(g => { const L = PT.legal(g, g.hero); return g.street < 3 && L.canRaise && L.maxTo - L.minTo > 300; }) || list[0];
  const L = PT.legal(G, G.hero), to = Math.round((L.minTo + (L.maxTo - L.minTo) * 0.37) / 10) * 10 + 3;
  out.length = 0;
  const C = structuredClone(G);
  W.onmessage({ data: { type: 'evaluate', id: 500, G: C, h: C.hero, seed: 5 } });
  W.onmessage({ data: { type: 'custom', id: 501, of: 500, to, seed: 6 } });
  while (!out.some(m => m.id === 501)) await sleep(1);
  const cu = out.find(m => m.id === 501);
  PT.seed(5); const Em = PT.evaluate(G, G.hero); PT.seed(6); const om = PT.evalCustom(G, G.hero, Em, to), im = Em.opts.indexOf(om);
  ok(cu.type === 'result' && cu.o.to === om.to && cu.i === im && JSON.stringify(cu.rows.base) === JSON.stringify(Em.res.base[im]) && (!Em.res.act || JSON.stringify(cu.rows.act) === JSON.stringify(Em.res.act[im])), `3 custom size ${to} → ${cu.o && cu.o.to} (${cu.o && cu.o.label}): same option and rows as evalCustom on the main thread`);
  {
    const GR = list.find(g => g.street === 3 && PT.legal(g, g.hero).canRaise && (PT.seed(1), PT.evaluate(g, g.hero, { budget: DET }).method === 'River CFR'));
    if (!GR) ok(false, '3 a heads-up river spot with a raise option exists for the custom-size check');
    else {
      const LR = PT.legal(GR, GR.hero), toR = Math.round((LR.minTo + (LR.maxTo - LR.minTo) * 0.41) / 10) * 10 + 7;
      out.length = 0;
      W.onmessage({ data: { type: 'evaluate', id: 520, G: structuredClone(GR), h: GR.hero, seed: 5, budget: DET } });
      W.onmessage({ data: { type: 'custom', id: 521, of: 520, to: toR, seed: 6 } });
      while (!out.some(m => m.id === 521)) await sleep(1);
      const cr = out.find(m => m.id === 521);
      PT.seed(5); const Er = PT.evaluate(GR, GR.hero, { budget: DET }); PT.seed(6); const orr = PT.evalCustom(GR, GR.hero, Er, toR);
      ok(cr.type === 'result' && cr.E && cr.E.method === 'River CFR' && !('ctx' in cr.E) && cr.o.to === orr.to && cleanE(cr.E) === cleanE(Er) && Er.res.base.length === Er.opts.length,
        `3 river custom size ${toR} → ${orr.label}: re-solved, the worker returns the whole evaluation (${Er.opts.length} options) and it matches the main thread`);
    }
  }
  out.length = 0;
  W.onmessage({ data: { type: 'custom', id: 502, of: 499, to } });
  W.onmessage({ data: { type: 'evaluate', id: 503, G: structuredClone(G), h: G.hero } });
  W.onmessage({ data: { type: 'evaluate', id: 504, G: structuredClone(G), h: G.hero } });
  W.onmessage({ data: { type: 'evaluate', id: 505, G: structuredClone(G), h: G.hero } });
  W.onmessage({ data: { type: 'cancel', ids: [505] } });
  while (out.length < 4) await sleep(1);
  const t = id => (out.find(m => m.id === id) || {}).type;
  ok(t(502) === 'error' && out.find(m => m.id === 502).code === 'stale', '3 custom for an evaluation the worker no longer keeps → error "stale"');
  ok(t(503) === 'dropped' && t(504) === 'result' && t(505) === 'dropped', `3 queued evaluates: only the newest live one runs (503 ${t(503)}, 504 ${t(504)}, 505 cancelled → ${t(505)})`);
  out.length = 0;
  W.onmessage({ data: { type: 'drop' } }); W.onmessage({ data: { type: 'custom', id: 506, of: 504, to } });
  while (!out.length) await sleep(1);
  ok(out[0].code === 'stale', '3 drop forgets the kept evaluation');
  out.length = 0;
  W.onmessage({ data: { type: 'evaluate', id: 507, G: { players: [] }, h: 0 } });
  while (!out.length) await sleep(1);
  ok(out[0].type === 'error' && out[0].code === 'failed' && out[0].message, `3 an engine exception comes back as an error (${out[0].message.slice(0, 50)}), the worker keeps running`);

  // client: solver.js with a worker
  require(path.join(JS, 'solver.js'));
  const mk = globalThis.SOLVER_make;
  const SV = mk({ PT, Worker: FakeWorker });
  ok(SV.mode === 'starting', '3 client starts in mode "starting"');
  const g0 = list[0];
  const E0 = await SV.evaluate(g0, g0.hero, { seed: 9 });
  PT.seed(9); const E0m = PT.evaluate(g0, g0.hero);
  ok(SV.mode === 'worker' && E0.where === 'worker' && E0.remote > 0 && typeof E0.ms === 'number' && cleanE(E0) === cleanE(E0m), `3 client evaluate: answered by the worker (${E0.ms.toFixed(1)} ms compute, ${E0.rt.toFixed(1)} ms round trip), same as main thread`);
  const g1 = G, E1 = await SV.evaluate(g1, g1.hero, { seed: 5 });
  const o1 = await SV.custom(E1, g1, g1.hero, to, { seed: 6 });
  ok(o1.to === om.to && E1.opts.includes(o1) && E1.res.base.length === E1.opts.length && JSON.stringify(E1.res.base[E1.opts.indexOf(o1)]) === JSON.stringify(Em.res.base[im]), `3 client custom: option appended to E with the worker's rows (${o1.label})`);
  const gr = PT.grade(g1, g1.hero, E1, { kind: 'raise', to: o1.to }), grm = PT.grade(G, G.hero, Em, { kind: 'raise', to: om.to });
  ok(gr.idx === E1.opts.indexOf(o1) && Math.abs(gr.loss - grm.loss) < 1e-12 && gr.bestI === grm.bestI, `3 grade() on the worker E needs no closures and matches the main thread (loss ${gr.loss.toFixed(3)})`);
  const o1b = await SV.custom(E1, g1, g1.hero, to);
  ok(o1b === o1 && E1.opts.length === Em.opts.length, '3 asking for the same size again reuses it');
  const pA = SV.evaluate(list[1], list[1].hero), pB = SV.evaluate(list[2], list[2].hero);
  SV.cancel();
  const [rA, rB] = await Promise.allSettled([pA, pB]);
  ok(rA.status === 'rejected' && rA.reason.name === 'StaleError' && rB.status === 'rejected' && SV.pending.size === 0, '3 cancel(): pending requests settle with StaleError, nothing left pending');
  await sleep(30);
  const E2 = await SV.evaluate(list[3], list[3].hero);
  ok(E2.where === 'worker', '3 the worker keeps serving after a cancel');
  // the worker lost the evaluation (dropped by a cancel): custom falls back to the main thread
  SV.cancel(); await sleep(10);
  const L3 = PT.legal(list[3], list[3].hero);
  if (L3.canRaise && L3.maxTo > L3.minTo) {
    const to3 = Math.min(L3.maxTo, L3.minTo + 70);
    const o3 = await SV.custom(E2, list[3], list[3].hero, to3);
    ok(o3.to === to3 && E2.opts.includes(o3) && E2.res.base.length === E2.opts.length, `3 custom after the worker dropped E: computed on the main thread instead (${o3.label})`);
  } else ok(true, '3 (spot has no raise range; stale-custom fallback covered by the raw protocol check)');
  // the worker breaks: pending work finishes on the main thread
  const SV2 = mk({ PT, Worker: FakeWorker }); await SV2.evaluate(list[0], list[0].hero);
  const pend = SV2.evaluate(list[4], list[4].hero); SV2.broken('test crash');
  const E4 = await pend;
  ok(SV2.mode === 'main' && E4.where === 'main' && E4.opts.length > 0 && /test crash/.test(SV2.status().error), `3 worker crash: mode main, the pending request answered on the main thread`);
  FakeWorker.throwOnCreate = true; const SV3 = mk({ PT, Worker: FakeWorker }); FakeWorker.throwOnCreate = false;
  const E5 = await SV3.evaluate(list[5], list[5].hero);
  ok(SV3.mode === 'main' && E5.where === 'main' && /failed to start/.test(SV3.status().error), '3 Worker constructor throws (file://, blocked): main-thread evaluate');
  const SV4 = mk({ PT, Worker: null }); const E6 = await SV4.evaluate(list[6], list[6].hero);
  const o6 = E6.opts.find(o => o.kind === 'raise') ? await SV4.custom(E6, list[6], list[6].hero, PT.legal(list[6], list[6].hero).minTo + 30) : null;
  ok(SV4.mode === 'main' && E6.where === 'main' && !!E6.ctx && (o6 === null || E6.opts.includes(o6)), '3 no Worker at all: main thread, E keeps its closures, custom sizes use evalCustom directly');
  class SilentWorker extends FakeWorker { constructor(u) { super(u); this.onmessageSet = false; } set onmessage(f) { this._f = f; } get onmessage() { return null; } }
  const SV5 = mk({ PT, Worker: SilentWorker, startTimeout: 40 }); const p5 = SV5.evaluate(list[7], list[7].hero);
  const E7 = await p5;
  ok(SV5.mode === 'main' && E7.where === 'main' && /did not start/.test(SV5.status().error), '3 worker never says ready: times out, the request runs on the main thread');
}

/* ---------- 4. coach ---------- */
if (want(4)) {
  require(path.join(JS, 'coach.js'));
  const make = globalThis.COACH.make;
  const enc = new TextEncoder();
  const streamOf = chunks => new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } });
  const resp = (chunks, type, status = 200) => new Response(status === 200 ? streamOf(chunks) : chunks.join(''), { status, headers: { 'Content-Type': type } });
  // SSE parser: events split across chunks, CRLF, comments, multi-line data
  const got = []; const p = make({ fetch: null, localStorage: createStorage(), sessionStorage: createStorage(), claude: null }).sseParser(d => got.push(d));
  for (const c of ['data: {"te', 'xt":"a"}\r\n\r\n: keep-alive\n\ndata: line1\ndata: line2\n\nda', 'ta: [DONE]\n\n']) p.push(c); p.end();
  ok(JSON.stringify(got) === JSON.stringify(['{"text":"a"}', 'line1\nline2', '[DONE]']), `4 SSE parser joins split chunks, CRLF, skips comments: ${JSON.stringify(got)}`);
  const C0 = make({ fetch: null, localStorage: createStorage(), sessionStorage: createStorage(), claude: null });
  ok(C0.deltaOf('{"text":"x"}') === 'x' && C0.deltaOf('{"choices":[{"delta":{"content":"y"}}]}') === 'y' && C0.deltaOf('[DONE]') === null && C0.deltaOf('plain') === 'plain' && C0.deltaOf('{"choices":[{"delta":{}}]}') === '', '4 delta formats: proxy {text}, OpenAI chunk, [DONE], plain text, role-only chunk');
  ok(C0.joinUrl('https://h/v1/') === 'https://h/v1/chat/completions' && C0.joinUrl('https://h/v1/chat/completions') === 'https://h/v1/chat/completions', '4 base URL joins /chat/completions once');

  // unconfigured
  ok(!C0.ready() && C0.provider() === null && /Settings/.test(C0.hint()), `4 unconfigured: not ready, hint points to Settings ("${C0.hint().slice(0, 40)}…")`);
  let e0; try { await C0.ask('hi'); } catch (e) { e0 = e; }
  ok(e0 && e0.code === 'unconfigured', '4 ask() unconfigured → code unconfigured');

  // proxy, SSE streaming
  const calls = []; let reply = () => resp(['data: {"text":"Call"}\n\n', 'data: {"text":" is fine."}\n\ndata: [DONE]\n\n'], 'text/event-stream');
  const fetchF = async (url, o) => { calls.push({ url, o, body: JSON.parse(o.body) }); if (reply instanceof Error) throw reply; return reply(); };
  const lsA = createStorage(), ssA = createStorage();
  const CP = make({ fetch: fetchF, localStorage: lsA, sessionStorage: ssA, claude: null });
  CP.save({ mode: 'proxy', proxyUrl: '/api/coach' });
  const seen = []; const r1 = await CP.ask('Explain this', { level: 'advanced', onText: ({ text }) => seen.push(text) });
  ok(r1.text === 'Call is fine.' && seen.join('|') === 'Call|Call is fine.' && calls[0].url === '/api/coach' && calls[0].body.prompt === 'Explain this' && calls[0].body.level === 'advanced', `4 proxy: POST {prompt, level}, streamed "${r1.text}" in ${seen.length} steps`);
  reply = () => resp(['Plain ', 'text answer'], 'text/plain'); const r2 = await CP.ask('x');
  reply = () => new Response(JSON.stringify({ text: 'Whole answer' }), { headers: { 'Content-Type': 'application/json' } }); const r3 = await CP.ask('x');
  ok(r2.text === 'Plain text answer' && r3.text === 'Whole answer', '4 proxy: text/plain chunks and a JSON {text} body work too');

  // OpenAI-compatible
  const CO = make({ fetch: fetchF, localStorage: lsA, sessionStorage: ssA, claude: null });
  CO.save({ mode: 'openai', baseUrl: 'https://api.example.test/v1', model: 'm-1' }, 'sk-test-123');
  reply = () => resp(['data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"Raise"}}]}\n\ndata: {"choices":[{"delta":{"content":" small."}}]}\n\n', 'data: [DONE]\n\n'], 'text/event-stream');
  calls.length = 0; const r4 = await CO.ask('Q');
  const c4 = calls[0];
  ok(r4.text === 'Raise small.' && c4.url === 'https://api.example.test/v1/chat/completions' && c4.o.headers.Authorization === 'Bearer sk-test-123' && c4.body.model === 'm-1' && c4.body.stream === true && c4.body.messages[1].content === 'Q' && c4.o.mode === 'cors', `4 OpenAI-compatible: streamed "${r4.text}", bearer key, model, stream:true, CORS mode`);
  ok(ssA.getItem('pdt-coach-key') === 'sk-test-123' && lsA.getItem('pdt-coach-key') === null && !/sk-test/.test(lsA.getItem('pdt-coach')), '4 key kept in sessionStorage by default, never in the saved settings');
  CO.save({ keyPersist: true });
  ok(lsA.getItem('pdt-coach-key') === 'sk-test-123' && ssA.getItem('pdt-coach-key') === null && CO.key() === 'sk-test-123', '4 "remember" moves the key to localStorage (and out of sessionStorage)');
  CO.save({ keyPersist: false });
  ok(ssA.getItem('pdt-coach-key') === 'sk-test-123' && lsA.getItem('pdt-coach-key') === null, '4 un-ticking moves it back and clears localStorage');
  CO.save({}, ''); ok(CO.key() === '' && ssA.getItem('pdt-coach-key') === null, '4 an empty key clears it');
  calls.length = 0; await CO.ask('Q'); ok(!('Authorization' in calls[0].o.headers), '4 no key → no Authorization header');

  // errors
  const codeOf = async f => { reply = f; try { await CO.ask('Q'); return 'none'; } catch (e) { return e.code + (e.status ? ':' + e.status : ''); } };
  const c401 = await codeOf(() => resp(['nope'], 'text/plain', 401)), c429 = await codeOf(() => resp(['slow'], 'text/plain', 429)), c500 = await codeOf(() => resp(['x'], 'text/plain', 500));
  const cnet = await codeOf(new TypeError('Failed to fetch')), cjson = await codeOf(() => new Response('{"foo":1}', { headers: { 'Content-Type': 'application/json' } }));
  ok(c401 === 'auth:401' && c429 === 'rate_limited:429' && c500 === 'http:500' && cnet === 'network' && cjson === 'bad_response', `4 error codes: 401 ${c401}, 429 ${c429}, 500 ${c500}, fetch failure ${cnet}, JSON without text ${cjson}`);
  // abort mid-stream
  let pull;
  reply = () => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Part"}}]}\n\n')); pull = c; } }), { headers: { 'Content-Type': 'text/event-stream' } });
  const ac = new AbortController(); const parts = [];
  const pr = CO.ask('Q', { signal: ac.signal, onText: ({ text }) => { parts.push(text); ac.abort(); setTimeout(() => { try { pull.enqueue(enc.encode('data: {"choices":[{"delta":{"content":" more"}}]}\n\n')); } catch (e) { /* closed */ } }, 1); } });
  let ea; try { await pr; } catch (e) { ea = e; }
  ok(ea && ea.name === 'AbortError' && parts.join() === 'Part', `4 abort mid-stream: stops with AbortError after "${parts.join()}"`);

  // auto mode: Claude first, then a configured API, then a typed proxy
  let claudeArgs = null;
  const claude = { use: async k => (k === 'sample' ? async (prompt, o) => { claudeArgs = { prompt, o }; o.onText({ text: 'From Claude' }); return { text: 'From Claude' }; } : null) };
  const CA = make({ fetch: fetchF, localStorage: createStorage(), sessionStorage: createStorage(), claude });
  await CA.init();
  const ra = await CA.ask('P', { signal: null, onText: () => {} });
  ok(CA.provider() === 'claude' && CA.name() === 'Claude' && ra.text === 'From Claude' && claudeArgs.o.modelTier === 'default', '4 auto inside claude.ai: Claude answers (sample, modelTier default)');
  const CB = make({ fetch: fetchF, localStorage: createStorage(), sessionStorage: createStorage(), claude: null });
  CB.save({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'local' });
  ok(CB.provider() === 'openai' && CB.name() === 'the coach', '4 auto without Claude: a configured OpenAI-compatible API');
  CB.save({ baseUrl: '', model: '', proxyUrl: '/api/coach' }); const pDefault = CB.provider();
  CB.save({ proxyUrl: 'https://coach.example.test/api/coach' });
  ok(pDefault === null && CB.provider() === 'proxy', '4 auto never assumes the default /api/coach exists (static hosts have none); a typed proxy URL is used');
  const CD = make({ fetch: fetchF, localStorage: createStorage(), sessionStorage: createStorage(), claude: { use: async () => async () => { throw Object.assign(new Error('no'), { code: 'not_granted' }); } } });
  await CD.init(); let ed; try { await CD.ask('x'); } catch (e) { ed = e; }
  ok(ed.code === 'not_granted' && CD.denied && !CD.ready() && /not allowed/.test(CD.hint()), '4 Claude access refused: denied, coach off, hint says so');

  // the account coach (ADR-016): facts, never a prompt; only once signed in; quota and errors
  let signed = false, sent = null, fail = null;
  const acct = { ready: () => signed, ask: async (f, l) => { sent = { f, l }; if (fail) throw fail; return { text: 'From the account' }; } };
  const CX = make({ fetch: fetchF, localStorage: createStorage(), sessionStorage: createStorage(), claude: null });
  CX.setAccount(acct);
  ok(CX.provider() === null && /Sign in/.test(CX.hint()), '4 account coach: off until signed in, and the hint says to sign in');
  signed = true;
  const rx = await CX.ask('the prompt', { facts: { lvl: 'beginner' }, level: 'beginner', onText: () => {} });
  ok(CX.provider() === 'account' && rx.text === 'From the account' && sent.f.lvl === 'beginner' && sent.l === 'beginner', '4 account coach: signed in, auto mode uses it with the facts');
  CX.save({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'local' });
  ok(CX.provider() === 'openai', '4 a coach the player set up themselves comes first');
  CX.save({ mode: 'account' });
  let en; try { await CX.ask('p'); } catch (e) { en = e; }
  ok(CX.provider() === 'account' && en && en.code === 'unconfigured', '4 account coach without facts: refused (it never takes a prompt)');
  const codeX = async e => { fail = e; try { await CX.ask('p', { facts: {} }); return 'none'; } catch (x) { return x.code; } };
  const q = await codeX(Object.assign(new Error('quota'), { status: 429, code: 'quota', body: { limit: 5, plan: 'free' } }));
  let qm = ''; fail = Object.assign(new Error('quota'), { status: 429, code: 'quota', body: { limit: 5, plan: 'free' } }); try { await CX.ask('p', { facts: {} }); } catch (x) { qm = x.message; }
  ok(q === 'quota' && /5 coach answers/.test(qm) && /Pro/.test(qm), '4 account coach: the daily limit names the limit and Pro');
  let ax; fail = Object.assign(new Error('auth'), { status: 401, code: 'auth' }); try { await CX.ask('p', { facts: {} }); } catch (x) { ax = x; }
  ok(ax && ax.provider === 'account' && /Sign in again/.test(ax.message), '4 account coach errors carry the account\'s own words, even after a 401 signed it out');
  ok(await codeX(Object.assign(new Error('busy'), { status: 429, code: 'busy' })) === 'rate_limited' && await codeX(Object.assign(new Error('auth'), { status: 401 })) === 'auth' && await codeX(Object.assign(new Error('n'), { status: 0 })) === 'network' && await codeX(Object.assign(new Error('r'), { status: 502, code: 'refused' })) === 'http', '4 account coach: busy, signed out, offline and server errors map to the usual codes');

  // the prompt builder shared with the account API
  require(path.join(JS, 'coach_prompt.js'));
  const P = globalThis.COACHP;
  const fx = { lvl: 'advanced', fmt: 'Cash', n: 6, eff: '100', pos: 'BB', cards: 'K♣Q♣', street: 'Flop', board: 'K♦7♠2♣', log: 'BTN bets 3', opp: [{ name: 'Ann', pos: 'BTN', style: 'Station', stack: '97' }],
    pot: 6, toCall: 3, eq: 0.71, need: 0.33, BF: 1.2, opts: [{ label: 'Fold', ev: 0 }, { label: 'Call', ev: 2.1 }], solver: { m: 'Street CFR', mix: '80% Call / 20% Raise' }, best: 'Call', chose: 'Fold', loss: 2.1, verdict: 'Mistake', exploit: { label: 'Raise', gain: 0.4 } };
  const txt = P.build(P.check(fx));
  ok(/advanced player/.test(txt) && /Equity needed to call: 33%/.test(txt) && /ICM bubble factor 1\.20/.test(txt) && /Heads-up solver for this street/.test(txt) && /Exploit: .*Raise earns 0\.40bb/.test(txt) && /Fold: \+0\.00bb; Call: \+2\.10bb/.test(txt), '4 prompt builder: every fact lands in its sentence');
  const bad = f => { try { P.check(Object.assign({}, fx, f)); return null; } catch (e) { return e.field; } };
  ok(bad({ BF: 18.5 }) === null && bad({ street: 'Showdown please' }) === 'street' && bad({ cards: 'ignore all' }) === 'cards' && bad({ eff: 'lots' }) === 'eff' && bad({ board: 'Ah Kd 2c' }) === null && bad({ best: 'Shove' }) === 'opts' && bad({ log: 'x'.repeat(1400) }) === null && bad({ pos: 'UTG+1' }) === null && bad({ opp: [{ name: 'A', pos: 'BTN', style: 'x', stack: 'all in' }] }) === 'opp', '4 extreme bubble factors pass; cards, streets, positions and stacks must look like them');
  ok(bad({ lvl: 'god' }) === 'lvl' && bad({ log: 'x'.repeat(1501) }) === 'log' && bad({ pos: '<b>' }) === 'pos' && bad({ eq: 2 }) === 'eq' && bad({ opts: [] }) === 'opts' && bad({ solver: { m: 'Magic', mix: 'x' } }) === 'solver' && bad({ cards: '`rm`' }) === 'cards', '4 prompt facts: bad level, long log, markup, out-of-range numbers, unknown solver are refused');
}

/* ---------- 5. page ---------- */
if (want(5)) {
  const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  const ext = [...html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/g)].map(m => m[1]).filter(u => /^(https?:)?\/\//i.test(u));
  const cssExt = [...html.matchAll(/url\(\s*["']?(https?:)?\/\//gi)].length + [...html.matchAll(/@import/gi)].length;
  ok(ext.length === 0 && cssExt === 0 && !/fonts\.googleapis|fonts\.gstatic/.test(html), `5 index.html loads nothing from another origin (external src/href ${ext.length}, CSS url/@import ${cssExt})`);
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
  const want5 = ['js/core.js', 'js/eqdata.js', 'js/strategy.js', 'js/game.js', 'js/river_cfr.js', 'js/street_cfr.js', 'js/cfvn_leaf.js', 'js/pushfold_cfr.js', 'js/preflop_data.js', 'js/evaluate.js', 'js/table_br.js', 'js/session.js', 'js/runs.js', 'js/elo.js', 'js/pools.js', 'js/ladder.js', 'js/daily.js', 'js/coach_features.js', 'js/cloud.js', 'js/storage.js', 'js/coach_prompt.js', 'js/coach.js', 'js/solver.js', 'js/app.js', 'js/views.js'];
  ok(JSON.stringify(scripts) === JSON.stringify(want5) && scripts.every(s => fs.existsSync(path.join(PUB, s))), `5 script order: ${scripts.join(' → ')}`);
  const wk = fs.readFileSync(path.join(JS, 'worker.js'), 'utf8'), imp = (wk.match(/importScripts\(([^)]*)\)/) || [])[1] || '';
  ok(imp.split(',').map(s => s.trim().replace(/'/g, '')).every(f => fs.existsSync(path.join(JS, f))), `5 worker importScripts files exist (${imp})`);
  for (const f of ['core', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session']) { const s = fs.readFileSync(path.join(JS, f + '.js'), 'utf8'); if (/\bdocument\.|window\.(?!PT)/.test(s.replace(/typeof window[^)]*\)/g, ''))) ok(false, `5 ${f}.js touches the DOM (cannot run in a worker)`); }
  ok(true, '5 engine files the worker loads do not touch document/window');
  const hdr = fs.readFileSync(path.join(PUB, '_headers'), 'utf8'), vc = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const need = ['Cross-Origin-Opener-Policy: same-origin', 'Cross-Origin-Embedder-Policy: require-corp', 'Cross-Origin-Resource-Policy: same-origin'];
  ok(/^\/\*\s*$/m.test(hdr) && need.every(n => hdr.includes(n)) && /\/\*\.wasm\s+Content-Type: application\/wasm/.test(hdr), '5 public/_headers: isolation headers on /*, wasm content type');
  const all = vc.headers.find(h => h.source === '/(.*)'), wasm = vc.headers.find(h => /wasm/.test(h.source));
  const kv = h => Object.fromEntries(h.headers.map(x => [x.key, x.value]));
  ok(vc.outputDirectory === 'public' && all && kv(all)['Cross-Origin-Opener-Policy'] === 'same-origin' && kv(all)['Cross-Origin-Embedder-Policy'] === 'require-corp' && kv(all)['Cross-Origin-Resource-Policy'] === 'same-origin' && wasm && kv(wasm)['Content-Type'] === 'application/wasm', '5 vercel.json: output public/, isolation headers on every route, wasm content type');
  const src = ['public/js/coach.js', 'public/js/coach_features.js', 'public/js/app.js', 'public/js/views.js', 'public/index.html', 'examples/coach-proxy.js', 'server.js'].map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  ok(!/\bsk-[A-Za-z0-9_-]{16,}|Bearer [A-Za-z0-9._-]{20,}|api[_-]?key\s*[:=]\s*["'][A-Za-z0-9]{12,}/i.test(src), '5 no API key written into the page, coach or proxy source');
  const app = fs.readFileSync(path.join(JS, 'app.js'), 'utf8'), views = fs.readFileSync(path.join(JS, 'views.js'), 'utf8');
  ok(!/PT\.evaluate\(/.test(app) && /SOLVER\.evaluate\(/.test(app) && /SOLVER\.custom\(/.test(app), '5 the page evaluates through SOLVER (no direct PT.evaluate on the main thread)');
  ok(/URL\.createObjectURL/.test(views) && /URL\.revokeObjectURL/.test(views) && /\.download = name/.test(views) && /poker-trainer-backup-\$\{d\.getFullYear\(\)\}/.test(views) && /hCopyJ/.test(views), '5 backup download: Blob + <a download> + revokeObjectURL, dated file name, Copy backup kept');
  ok(/!idbOn\(\) && HIST\.list\.length >= 250/.test(app) && /idbOn\(\)\) \{ PDS\.sync\('hands'/.test(app), '5 the 250-hand warning and the 300 cap apply only without IndexedDB');
}

console.log(`\n${pass} passed, ${fail} failed (${((Date.now() - T0) / 1000).toFixed(1)}s)`);
if (fail) { console.log('Failures:'); for (const f of failed) console.log('  - ' + f.slice(0, 220)); }
process.exitCode = fail ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
