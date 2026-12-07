/* A small in-memory IndexedDB for Node tests of public/js/storage.js. It covers what storage.js uses: open with
   upgrade, object stores with keyPath, indexes (recorded, and invalid keys skipped as in the spec), readonly and
   readwrite transactions with get / getAll / getAllKeys / put / delete, request and transaction events, and the
   rule that a request on a finished transaction throws. Writes apply when the transaction commits.
   Knobs for failure tests: openThrows, openFails, dropPutsFor (ids whose puts are silently lost), failCommit. */
'use strict';
const tick = f => setTimeout(f, 0);
const clone = v => structuredClone(v);
const validKey = k => typeof k === 'string' || (typeof k === 'number' && !Number.isNaN(k)) || k instanceof Date || Array.isArray(k);

function createIDB(opts = {}) {
  const dbs = new Map(); // name → { version, stores: Map(name → { keyPath, rows: Map, indexes: Map(name → keyPath) }) }
  const factory = { opts, dbs, opened: 0 };

  function request(tx) { return { result: undefined, error: null, onsuccess: null, onerror: null, transaction: tx }; }

  function makeDB(name, rec) {
    const db = {
      name, get version() { return rec.version; },
      objectStoreNames: { contains: n => rec.stores.has(n), get length() { return rec.stores.size; } },
      onversionchange: null,
      close() { db.closed = true; },
      createObjectStore(n, o) {
        if (!db._upgrading) throw new Error('InvalidStateError: not in an upgrade');
        const st = { keyPath: o && o.keyPath, rows: new Map(), indexes: new Map() };
        rec.stores.set(n, st);
        return { createIndex: (iname, kp) => { st.indexes.set(iname, kp); return {}; } };
      },
      transaction(names, mode = 'readonly') {
        if (db.closed) throw new Error('InvalidStateError: database closed');
        names = [].concat(names);
        for (const n of names) if (!rec.stores.has(n)) throw new Error('NotFoundError: no store ' + n);
        return makeTx(rec, names, mode);
      }
    };
    return db;
  }

  function makeTx(rec, names, mode) {
    const tx = { mode, oncomplete: null, onerror: null, onabort: null, error: null, finished: false };
    const pending = []; // writes, applied on commit
    let open = 0, timer = null;
    const maybeCommit = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (open || tx.finished) return;
        tx.finished = true;
        if (opts.failCommit) { tx.error = new Error('QuotaExceededError'); if (tx.onerror) tx.onerror({ target: tx }); if (tx.onabort) tx.onabort({ target: tx }); return; }
        for (const w of pending) w();
        if (tx.oncomplete) tx.oncomplete({ target: tx });
      }, 0);
    };
    maybeCommit(); // a transaction with no requests completes too
    const run = (fn) => {
      if (tx.finished) throw new Error('TransactionInactiveError: transaction has finished');
      const r = request(tx);
      open++;
      tick(() => {
        try { r.result = fn(); open--; if (r.onsuccess) r.onsuccess({ target: r }); }
        catch (e) { open--; r.error = e; if (r.onerror) r.onerror({ target: r }); }
        maybeCommit();
      });
      return r;
    };
    tx.objectStore = n => {
      if (!names.includes(n)) throw new Error('NotFoundError: store not in transaction ' + n);
      const st = rec.stores.get(n);
      // reads see this transaction's own earlier writes
      const view = () => { const m = new Map(st.rows); for (const w of pending) w(m); return m; };
      const ro = () => { if (mode !== 'readwrite') throw new Error('ReadOnlyError'); };
      return {
        get: k => run(() => { const v = view().get(k); return v === undefined ? undefined : clone(v); }),
        getAll: () => run(() => [...view().entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(e => clone(e[1]))),
        getAllKeys: () => run(() => [...view().keys()].sort()),
        count: () => run(() => view().size),
        put: v => { ro(); const k = v[st.keyPath]; if (!validKey(k)) throw new Error('DataError: invalid key');
          const row = clone(v); const drop = opts.dropPutsFor && opts.dropPutsFor.has(k);
          return run(() => { if (!drop) pending.push((m = st.rows) => m.set(k, clone(row))); return k; }); },
        delete: k => { ro(); return run(() => { pending.push((m = st.rows) => m.delete(k)); }); },
        index: iname => {
          const kp = st.indexes.get(iname);
          if (kp === undefined) throw new Error('NotFoundError: no index ' + iname);
          return { getAll: q => run(() => [...view().values()].filter(v => validKey(v[kp]) && (q === undefined || v[kp] === q)).map(clone)) };
        }
      };
    };
    return tx;
  }

  factory.open = (name, version) => {
    if (opts.openThrows) throw new Error('SecurityError: IndexedDB blocked');
    factory.opened++;
    const r = request(null);
    r.onupgradeneeded = null; r.onblocked = null;
    tick(() => {
      if (opts.openFails) { r.error = new Error('UnknownError: could not open'); if (r.onerror) r.onerror({ target: r }); return; }
      let rec = dbs.get(name);
      const old = rec ? rec.version : 0;
      if (!rec) { rec = { version: 0, stores: new Map() }; dbs.set(name, rec); }
      const db = makeDB(name, rec);
      r.result = db;
      if ((version || 1) > old) {
        rec.version = version || 1;
        db._upgrading = true;
        if (r.onupgradeneeded) r.onupgradeneeded({ target: r, oldVersion: old, newVersion: rec.version });
        db._upgrading = false;
      }
      if (r.onsuccess) r.onsuccess({ target: r });
    });
    return r;
  };
  return factory;
}

/* Web Storage in memory, with an optional byte quota */
function createStorage(quota = Infinity) {
  const m = new Map();
  const used = () => { let n = 0; for (const [k, v] of m) n += k.length + v.length; return n; };
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { v = String(v); const before = m.get(k); m.set(k, v); if (used() > quota) { if (before === undefined) m.delete(k); else m.set(k, before); const e = new Error('QuotaExceededError'); e.name = 'QuotaExceededError'; throw e; } },
    removeItem: k => { m.delete(k); },
    clear: () => m.clear(),
    key: i => [...m.keys()][i] || null,
    get length() { return m.size; },
    _map: m
  };
}

module.exports = { createIDB, createStorage };
