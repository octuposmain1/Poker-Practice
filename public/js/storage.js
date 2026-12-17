/* Local storage for saved hands and runs.
   IndexedDB database "pdt-db" (version 1) when the browser has it:
     hands  key id, indexes t, run, mode, star
     runs   key id, index t
     meta   key k (schema version, migration record)
   IndexedDB cannot index booleans, so a starred hand is stored with _s: 1 and the "star" index reads that field; the
   field is removed again when hands are loaded.
   On the first load with IndexedDB, "pdt-history" and "pdt-runs" are copied from localStorage (newer record wins),
   checked, and only then renamed to "pdt-history-migrated" / "pdt-runs-migrated", which stay as a fallback copy.
   Without IndexedDB (or when it fails to open) the app keeps using localStorage as before.
   Works in browsers and in Node (tests pass their own indexedDB and localStorage). Global: PDS. */
(function (root) {
'use strict';
const DB_NAME = 'pdt-db', DB_VER = 1, MARK = 'pdt-store', LS_H = 'pdt-history', LS_R = 'pdt-runs', MIG = '-migrated';

function make(env) {
  env = env || {};
  const idbF = 'indexedDB' in env ? env.indexedDB : (typeof root.indexedDB !== 'undefined' ? root.indexedDB : null);
  const ls = 'localStorage' in env ? env.localStorage : (() => { try { return root.localStorage || null; } catch (e) { return null; } })();
  const lsGet = k => { try { return ls ? ls.getItem(k) : null; } catch (e) { return null; } };
  const lsSet = (k, v) => { try { if (ls) { ls.setItem(k, v); return true; } } catch (e) { /* full or blocked */ } return false; };
  const lsDel = k => { try { if (ls) ls.removeItem(k); } catch (e) { /* blocked */ } };
  const parseArr = raw => { if (raw == null) return null; try { const v = JSON.parse(raw); return Array.isArray(v) ? v : null; } catch (e) { return null; } };

  const S = {
    /* 'opening' until init() settles, then 'idb' or 'local' */
    mode: idbF ? 'opening' : 'local',
    /* true when an earlier visit already moved the history into IndexedDB */
    marked: lsGet(MARK) === 'idb',
    db: null, error: null, migrated: null,
    known: { hands: new Set(), runs: new Set() },
    onerror: null
  };
  const queue = { put: new Map(), del: new Map() }; // key store+id → record / store
  let flushP = null;

  const req2p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const txDone = tx => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('transaction aborted')); });

  function open() {
    return new Promise((res, rej) => {
      let r;
      try { r = idbF.open(DB_NAME, DB_VER); } catch (e) { rej(e); return; }
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('hands')) {
          const h = db.createObjectStore('hands', { keyPath: 'id' });
          h.createIndex('t', 't'); h.createIndex('run', 'run'); h.createIndex('mode', 'mode'); h.createIndex('star', '_s');
        }
        if (!db.objectStoreNames.contains('runs')) db.createObjectStore('runs', { keyPath: 'id' }).createIndex('t', 't');
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
      r.onblocked = () => { /* another tab holds an older version open; onsuccess follows once it closes */ };
    });
  }
  /* What goes into the store: a JSON copy (exactly what localStorage held before), with the star index field */
  function toRow(store, x) {
    const o = JSON.parse(JSON.stringify(x));
    if (store === 'hands') { if (o.star) o._s = 1; else delete o._s; }
    return o;
  }
  function fromRow(o) { if (o && '_s' in o) delete o._s; return o; }
  const storeOf = x => x && x.typ === 'run' ? 'runs' : 'hands';
  const stamp = x => Math.max(x.t || 0, x.ed || 0);
  /* runs: more hands played, or finished, beats a stale copy; otherwise the newer edit */
  const better = (store, x, l) => store === 'runs'
    ? ((x.hands || 0) > (l.hands || 0) || (x.status !== 'live' && l.status === 'live') || ((x.hands || 0) === (l.hands || 0) && x.status === l.status && stamp(x) > stamp(l)))
    : stamp(x) > stamp(l);

  /* Copy localStorage hands and runs into the database. Returns the counts, or null when there was nothing. */
  async function migrate(db) {
    const rawH = lsGet(LS_H), rawR = lsGet(LS_R);
    const hs = parseArr(rawH), rs = parseArr(rawR);
    if (!hs && !rs) return null;
    const ok = x => x && typeof x.id === 'string' && x.id;
    const src = { hands: (hs || []).filter(x => ok(x) && x.dec), runs: (rs || []).filter(x => ok(x) && x.typ === 'run') };
    // read what is there first, then write in one transaction with no awaits inside it
    const rtx0 = db.transaction(['hands', 'runs'], 'readonly');
    const cur = { hands: new Map((await req2p(rtx0.objectStore('hands').getAll())).map(x => [x.id, x])), runs: new Map((await req2p(rtx0.objectStore('runs').getAll())).map(x => [x.id, x])) };
    const tx = db.transaction(['hands', 'runs', 'meta'], 'readwrite'), done = txDone(tx);
    const n = { hands: 0, runs: 0 };
    for (const store of ['hands', 'runs']) {
      const os = tx.objectStore(store);
      for (const x of src[store]) {
        const c = cur[store].get(x.id);
        if (!c || better(store, x, c)) { os.put(toRow(store, x)); n[store]++; }
      }
    }
    tx.objectStore('meta').put({ k: 'migration', v: { at: Date.now(), hands: src.hands.length, runs: src.runs.length, written: n } });
    await done;
    // check every id made it before the localStorage copy is renamed
    const rtx = db.transaction(['hands', 'runs'], 'readonly');
    const have = { hands: new Set(await req2p(rtx.objectStore('hands').getAllKeys())), runs: new Set(await req2p(rtx.objectStore('runs').getAllKeys())) };
    for (const store of ['hands', 'runs']) for (const x of src[store]) if (!have[store].has(x.id)) throw new Error('migration check failed for ' + store + ' ' + x.id);
    // remove first (a nearly full localStorage has no room for a second copy), then keep the renamed copy
    if (rawH != null) { lsDel(LS_H); lsSet(LS_H + MIG, rawH); }
    if (rawR != null) { lsDel(LS_R); lsSet(LS_R + MIG, rawR); }
    return { hands: src.hands.length, runs: src.runs.length, written: n };
  }

  /* Open the database, migrate, and load everything. Resolves { mode, hands, runs, migrated }. Never rejects:
     any failure ends in mode 'local' with the localStorage lists. */
  async function init() {
    if (S.mode === 'local' || !idbF) { S.mode = 'local'; return { mode: 'local', hands: localList(LS_H), runs: localList(LS_R), migrated: null }; }
    try {
      const db = await open();
      db.onversionchange = () => { db.close(); }; // a newer version in another tab: let it upgrade
      S.db = db;
      S.migrated = await migrate(db);
      lsSet(MARK, 'idb'); S.marked = true;
      const meta = db.transaction('meta', 'readwrite'); meta.objectStore('meta').put({ k: 'schema', v: DB_VER }); await txDone(meta);
      const tx = db.transaction(['hands', 'runs'], 'readonly');
      const hands = (await req2p(tx.objectStore('hands').getAll())).map(fromRow).sort((a, b) => b.t - a.t);
      const runs = (await req2p(tx.objectStore('runs').getAll())).sort((a, b) => b.t - a.t);
      for (const x of hands) S.known.hands.add(x.id);
      for (const x of runs) S.known.runs.add(x.id);
      S.mode = 'idb';
      schedule(); // writes asked for while the database was opening
      return { mode: 'idb', hands, runs, migrated: S.migrated };
    } catch (e) {
      S.error = e; S.mode = 'local'; S.db = null; queue.put.clear(); queue.del.clear();
      if (typeof console !== 'undefined') console.warn('IndexedDB unavailable, history stays in localStorage:', e);
      return { mode: 'local', hands: localList(LS_H), runs: localList(LS_R), migrated: null };
    }
  }
  /* The localStorage list; after a migration, its renamed copy (used when the database later fails to open) */
  function localList(k) { return parseArr(lsGet(k)) || parseArr(lsGet(k + MIG)) || []; }
  /* What the app loads before init() settles: the localStorage list, unless the history already lives in the database */
  function bootList(k) { return S.marked && idbF ? (parseArr(lsGet(k)) || []) : localList(k); }

  /* Writes are batched into one transaction per tick */
  function schedule() {
    if (S.mode !== 'idb') return Promise.resolve();
    if (flushP) return flushP;
    if (!queue.put.size && !queue.del.size) return Promise.resolve();
    flushP = new Promise(res => setTimeout(async () => {
      try { await flush(); } finally { flushP = null; res(); if (queue.put.size || queue.del.size) schedule(); }
    }, 0));
    return flushP;
  }
  async function flush() {
    const puts = [...queue.put.values()], dels = [...queue.del.entries()];
    queue.put.clear(); queue.del.clear();
    if (!puts.length && !dels.length) return;
    try {
      const tx = S.db.transaction(['hands', 'runs'], 'readwrite'), done = txDone(tx);
      for (const [k, store] of dels) tx.objectStore(store).delete(k.slice(store.length + 1));
      for (const { store, row } of puts) tx.objectStore(store).put(row);
      await done;
    } catch (e) {
      S.error = e;
      if (typeof console !== 'undefined') console.warn('Could not save to IndexedDB:', e);
      if (typeof S.onerror === 'function') S.onerror(e);
    }
  }
  const uses = () => S.mode === 'idb' || (S.mode === 'opening' && S.marked);

  /* Save one record (a hand, or a run when x.typ === 'run'). A no-op in localStorage mode. */
  function put(x) {
    if (!x || !x.id || S.mode === 'local') return Promise.resolve();
    const store = storeOf(x), k = store + ':' + x.id;
    let row;
    try { row = toRow(store, x); } catch (e) { return Promise.resolve(); }
    queue.del.delete(k); queue.put.set(k, { store, row }); S.known[store].add(x.id);
    schedule(); return settle();
  }
  function del(store, ids) {
    if (S.mode === 'local') return Promise.resolve();
    for (const id of [].concat(ids)) { const k = store + ':' + id; queue.put.delete(k); queue.del.set(k, store); S.known[store].delete(id); }
    schedule(); return settle();
  }
  /* Make the store match the in-memory list: delete what this tab knows about and the list no longer has, add what is
     new. Records changed in place are saved with put(). Records another tab added are left alone. */
  function sync(store, list) {
    if (S.mode === 'local') return Promise.resolve();
    const ids = new Set(list.map(x => x.id)), gone = [];
    for (const id of S.known[store]) if (!ids.has(id)) gone.push(id);
    if (gone.length) del(store, gone);
    for (const x of list) if (!S.known[store].has(x.id)) put(x);
    schedule(); return settle();
  }
  /* Empty both stores, including records this tab never loaded (another account's history set aside, ADR-015) */
  async function clear() {
    if (S.mode === 'opening') throw new Error('IndexedDB is still opening'); // the caller keeps its marker and tries again
    await settle();
    queue.put.clear(); queue.del.clear(); S.known.hands.clear(); S.known.runs.clear();
    await settle();
    if (S.mode !== 'idb' || !S.db) return;
    try { const tx = S.db.transaction(['hands', 'runs'], 'readwrite'), done = txDone(tx); tx.objectStore('hands').clear(); tx.objectStore('runs').clear(); await done; }
    catch (e) { S.error = e; throw e; } // the caller keeps its marker and tries again on the next load
  }
  /* Wait for every queued write (tests, and before an export) */
  async function settle() { while (flushP) await flushP; }
  function label() { return S.mode === 'idb' ? 'IndexedDB' : S.mode === 'opening' ? 'opening IndexedDB…' : idbF ? 'localStorage (IndexedDB failed to open)' : 'localStorage (no IndexedDB)'; }

  return Object.assign(S, { init, put, del, sync, settle, clear, uses, bootList, localList, label, keys: { MARK, LS_H, LS_R, MIG, DB_NAME, DB_VER } });
}

root.PDS = make();
root.PDS.make = make;
})(typeof window !== 'undefined' ? window : globalThis);
