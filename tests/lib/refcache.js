/* An on-disk cache for the accuracy harness's reference solves (tests/t_accuracy.js sections 5, 8 and 9): the exact
   turn solves and tools/flop_ref's flop solves, which take minutes each and do not change when only the app does.

   A reference is filed under a hash of everything that decides it, which the caller passes as the key: for a turn
   solve, the game as the solver receives it (every node, every payoff: pot, stacks, bet sizes, ICM or rake all show
   there), the combos and their weights, the board, the line to the decision and the solve's settings (target,
   iteration and time caps, storage); for a flop_ref run, its whole input file. Change any of it and the reference is
   solved again. What the key does not hold is the solver's own code: each entry records the build that made it (a
   hash of the solver binary), and report() counts entries loaded from another build, so a change to the solver's
   maths is visible; --refresh-cache solves everything again.

   Values are stored exactly: typed arrays as their bytes (the solver's strategies and values are 32-bit floats, kept
   as such), NaN and infinities by name, so a loaded reference is the one that was computed, bit for bit.
   Files: DIR/<kind>-<hash>.json.gz, written to a temporary name and renamed, so an interrupted run leaves no partial
   entry. The directory is gitignored. */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');

const TYPED = { Float32Array, Float64Array, Int8Array, Int16Array, Int32Array, Uint8Array, Uint16Array, Uint32Array };
const typedName = x => ArrayBuffer.isView(x) && !(x instanceof DataView) ? x.constructor.name : null;
const bytesOf = x => Buffer.from(x.buffer, x.byteOffset, x.byteLength);

/* the key's hash: a canonical walk (object keys sorted, undefined members skipped as JSON skips them, typed arrays as
   their type and bytes); a function in a key is an error, since its behaviour would not be in the hash */
function hashOf(obj) {
  const h = crypto.createHash('sha256');
  (function walk(x, at) {
    const t = typedName(x);
    if (t) { h.update(`<${t}:${x.length}>`); h.update(bytesOf(x)); return; }
    if (x === null) { h.update('null'); return; }
    switch (typeof x) {
      case 'number': h.update(Object.is(x, -0) ? '-0' : String(x)); return;
      case 'string': h.update(JSON.stringify(x)); return;
      case 'boolean': h.update(x ? 'true' : 'false'); return;
      case 'function': throw new Error(`refcache: a function in the key at ${at}`);
      case 'object':
        if (Array.isArray(x)) { h.update('['); x.forEach((v, i) => { walk(v === undefined ? null : v, `${at}[${i}]`); h.update(','); }); h.update(']'); return; }
        if (x instanceof Map) { walk([...x.entries()], at); return; }
        h.update('{');
        for (const k of Object.keys(x).sort()) { if (x[k] === undefined) continue; h.update(JSON.stringify(k) + ':'); walk(x[k], `${at}.${k}`); h.update(','); }
        h.update('}'); return;
      default: throw new Error(`refcache: cannot key a ${typeof x} at ${at}`);
    }
  })(obj, 'key');
  return h.digest('hex').slice(0, 32);
}

/* values to JSON and back, exactly */
function encode(x) {
  const t = typedName(x);
  if (t) return { $t: t, b: bytesOf(x).toString('base64') };
  if (typeof x === 'number') return Number.isFinite(x) ? x : { $n: String(x) };
  if (x === null || typeof x !== 'object') return x;
  if (Array.isArray(x)) return x.map(encode);
  if (x instanceof Map) return { $m: [...x.entries()].map(([k, v]) => [encode(k), encode(v)]) };
  const o = {}; for (const k of Object.keys(x)) if (x[k] !== undefined && typeof x[k] !== 'function') o[k] = encode(x[k]); return o;
}
function decode(x) {
  if (x === null || typeof x !== 'object') return x;
  if (Array.isArray(x)) return x.map(decode);
  if (x.$t) { const C = TYPED[x.$t], b = Buffer.from(x.b, 'base64'), ab = new ArrayBuffer(b.length); new Uint8Array(ab).set(b); return new C(ab); }
  if (x.$n) return Number(x.$n);
  if (x.$m) return new Map(x.$m.map(([k, v]) => [decode(k), decode(v)]));
  const o = {}; for (const k of Object.keys(x)) o[k] = decode(x[k]); return o;
}

/* hash a file's bytes (the solver binary), '' when it is missing */
function fileHash(file) { try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16); } catch (e) { return ''; } }

function RefCache(dir, opt = {}) {
  const read = opt.read !== false, write = opt.write !== false;
  const stats = { hit: 0, miss: 0, written: 0, otherBuild: 0, bad: 0, byKind: {} };
  const kindStats = k => stats.byKind[k] || (stats.byKind[k] = { hit: 0, miss: 0 });
  if (write) fs.mkdirSync(dir, { recursive: true });
  const fileOf = (kind, hash) => path.join(dir, `${kind}-${hash}.json.gz`);
  function load(kind, hash, build) {
    if (!read) return null;
    const f = fileOf(kind, hash);
    if (!fs.existsSync(f)) return null;
    try {
      const e = JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString('utf8'));
      if (e.kind !== kind || e.hash !== hash) { stats.bad++; return null; }
      if (build && e.build !== build) stats.otherBuild++;
      return decode(e.value);
    } catch (err) { stats.bad++; return null; }
  }
  function save(kind, hash, build, value) {
    if (!write) return;
    const f = fileOf(kind, hash), tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify({ kind, hash, build, made: new Date().toISOString(), value: encode(value) })));
    fs.renameSync(tmp, f);
    stats.written++;
  }
  /* the cached value for this key, or compute() it and file it; o.keep(value) returning false leaves a result out of
     the cache (a failed run), o.build is the solver build the value comes from. Returns { value, cached, hash } */
  function memo(kind, key, compute, o = {}) {
    const hash = hashOf(key), build = o.build || '';
    const got = load(kind, hash, build);
    if (got !== null) { stats.hit++; kindStats(kind).hit++; return { value: got, cached: true, hash }; }
    stats.miss++; kindStats(kind).miss++;
    const value = compute();
    if (!o.keep || o.keep(value)) save(kind, hash, build, value);
    return { value, cached: false, hash };
  }
  function report() {
    const kinds = Object.entries(stats.byKind).map(([k, s]) => `${k} ${s.hit} loaded, ${s.miss} solved`).join('; ');
    return `reference cache (${path.relative(process.cwd(), dir) || dir}${read ? '' : ', not read'}${write ? '' : ', not written'}): ${kinds || 'not used'}` +
      (stats.otherBuild ? `; ${stats.otherBuild} loaded entries were made by another solver build (--refresh-cache solves them again)` : '') +
      (stats.bad ? `; ${stats.bad} unreadable entries ignored` : '');
  }
  return { memo, report, stats, hashOf, dir };
}

module.exports = { RefCache, hashOf, encode, decode, fileHash };
