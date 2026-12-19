/* Accounts and cross-device sync (Wave 2.2, ADR-015). Sign-in is by passkey against the API in api/ (a Worker of its
   own); the page keeps working offline and the account follows:
   - hands and runs: every save or delete goes into an outbox in localStorage (ids only, the data is read at send time)
     that is sent in batches of 50 with backoff; a pull brings what other devices changed since the last pull (seq).
   - the Elo, ladder and Daily Cup ledgers: one versioned copy each on the server, merged with each module's own merge()
     on read and on a version conflict, so progress from two devices adds up and nothing is lost.
   Off until an API address is set: <meta name="pt-api" content="https://…"> or localStorage "pdt-api".
   Stored in localStorage: "pdt-acct" { token, user, after (last pulled seq), up (history not yet offered) } and
   "pdt-outbox" { id: 'set'|'del' }, and "pdt-owner" (the account this device's history and ledgers belong to: signing in
   to another account replaces them with that account's, through S.onswitch, and never uploads them there). */
(function (root) {
'use strict';
const PT = root.PT || (root.PT = {});
const BATCH = 50, META = ['elo', 'ladder', 'daily'];

const b64u = buf => { let s = ''; for (const c of new Uint8Array(buf)) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = s => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)), c => c.charCodeAt(0));

/* WebAuthn JSON <-> the browser's binary options and responses (the native helpers where the browser has them) */
function createOpts(o) {
  const P = root.PublicKeyCredential;
  if (P && typeof P.parseCreationOptionsFromJSON === 'function') return P.parseCreationOptionsFromJSON(o);
  return { ...o, challenge: unb64u(o.challenge), user: { ...o.user, id: unb64u(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map(c => ({ ...c, id: unb64u(c.id) })) };
}
function getOpts(o) {
  const P = root.PublicKeyCredential;
  if (P && typeof P.parseRequestOptionsFromJSON === 'function') return P.parseRequestOptionsFromJSON(o);
  return { ...o, challenge: unb64u(o.challenge), allowCredentials: (o.allowCredentials || []).map(c => ({ ...c, id: unb64u(c.id) })) };
}
function credJSON(c) {
  if (typeof c.toJSON === 'function') { try { return c.toJSON(); } catch (e) { /* below */ } }
  const r = c.response, out = { id: c.id, rawId: b64u(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults ? c.getClientExtensionResults() : {}, authenticatorAttachment: c.authenticatorAttachment || undefined };
  if (r.attestationObject) out.response = { clientDataJSON: b64u(r.clientDataJSON), attestationObject: b64u(r.attestationObject), transports: r.getTransports ? r.getTransports() : undefined };
  else out.response = { clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.authenticatorData), signature: b64u(r.signature), userHandle: r.userHandle ? b64u(r.userHandle) : undefined };
  return out;
}

class ApiError extends Error { constructor(status, code, body) { super(code || 'http_' + status); this.status = status; this.code = code; this.body = body; } }

/* env: { fetch, ls (localStorage-like), ss (sessionStorage-like, for the Google nonce), base, now, credentials
   (navigator.credentials), crypto, loc (location-like), setTimeout, clearTimeout } */
function make(env) {
  const ls = env.ls, now = env.now || (() => Date.now());
  const T = { set: env.setTimeout || root.setTimeout.bind(root), clear: env.clearTimeout || root.clearTimeout.bind(root) };
  const read = (k, d) => { try { const v = JSON.parse(ls.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const write = (k, v) => { try { ls.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } };
  const base = String(env.base || '').replace(/\/+$/, '');
  let A = read('pdt-acct', null);
  if (!A || typeof A.token !== 'string' || !A.user) A = null;
  // the outbox: id → 'set' | 'del' (no prototype, so an id like "constructor" is just an id); GEN: id → how many
  // times it was queued in this tab, so a change queued while an upload is out is never taken as sent
  const bare = o => Object.assign(Object.create(null), o);
  let OB = read('pdt-outbox', {}); OB = bare(OB && typeof OB === 'object' && !Array.isArray(OB) ? OB : {});
  /* Which copy of a doc is newer, as text that sorts: the API's stampOf, kept the same */
  const num = (x, w) => String(Math.max(0, Math.min(Number.isFinite(x) ? Math.floor(x) : 0, 10 ** w - 1))).padStart(w, '0');
  function stampOf(d) {
    const ed = Math.max(Number.isFinite(d.t) ? d.t : 0, Number.isFinite(d.ed) ? d.ed : 0);
    return d.typ === 'run' ? `${num(d.hands, 7)}:${d.status === 'live' ? 0 : 1}:${d.summary ? 1 : 0}:${num(ed, 15)}` : `0000000:1:0:${num(ed, 15)}`;
  }
  const GEN = new Map(), bump = id => GEN.set(id, (GEN.get(id) || 0) + 1);
  /* ready(): the page's lists are loaded (before that, getDoc cannot tell "not loaded yet" from "gone");
     keepRemote(data): a pulled doc is newer than this device's copy, so it wins over a queued save */
  const S = { pendingDels: null, dropped: 0, onswitch: null, beforeOut: null, busy: false, timer: 0, wait: 0, full: false, lastErr: null, metaErr: {}, getDoc: null, onchange: null, onauth: null, ready: () => true, keepRemote: null };
  const auth = u => { if (S.onauth) try { S.onauth(u); } catch (e) { console.warn('onauth:', e); } };
  const saveA = () => { if (A) write('pdt-acct', A); else ls.removeItem('pdt-acct'); };
  const saveOB = () => write('pdt-outbox', OB);
  const changed = () => { if (S.onchange) try { S.onchange(status()); } catch (e) { /* the page's problem */ } };

  /* auth false: no token on the request (sign-in steps). A 401 ends the session only if it answers the token still
     in use, and takes its queue with it, so nothing queued for one account can reach the next. */
  async function api(method, path, body, auth = true, signal) {
    if (!base) throw new ApiError(0, 'off');
    const h = body === undefined ? {} : { 'Content-Type': 'application/json' }, sent = auth && A ? A.token : null; // a GET needs no preflight for its type
    if (sent) h.Authorization = 'Bearer ' + sent;
    let r;
    try { r = await env.fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), mode: 'cors', credentials: 'omit', signal }); }
    catch (e) { if (signal && signal.aborted) throw e; throw new ApiError(0, 'network'); }
    let j = null; try { j = await r.json(); } catch (e) { /* empty */ }
    if (r.status === 401 && sent && A && A.token === sent) drop(true);
    if (!r.ok) throw new ApiError(r.status, j && j.error, j);
    return j;
  }
  /* expired: the session ended on its own (401), so deletes still waiting are kept for this account's next sign-in */
  /* Another tab signed in or out: the stored session is no longer this tab's */
  const moved = () => { const x = read('pdt-acct', null); return (x && x.token || null) !== (A ? A.token : null); };
  function drop(expired) {
    if (moved()) { A = null; OB = bare({}); T.clear(S.timer); auth(null); changed(); return; } // that tab's session and queue stay
    if (expired && A) { const pd = S.pendingDels ? S.pendingDels() : [], dels = Object.keys(OB).filter(id => OB[id] === 'del').concat(pd.filter(id => typeof id === 'string' && OB[id] !== 'del')); if (dels.length) write('pdt-leftdel', { uid: A.user.id, ids: dels.slice(0, 5000) }); }
    A = null; OB = bare({}); S.dropped = 0; S.full = false; S.lastErr = null; S.metaErr = {}; S.wait = 0; T.clear(S.timer); saveA(); saveOB(); auth(null); changed(); }

  function status() {
    return { enabled: !!base, signedIn: !!A, user: A ? A.user : null, pending: Object.keys(OB).length, dropped: S.dropped, busy: S.busy, full: S.full, error: S.lastErr || Object.values(S.metaErr)[0] || null, metaError: Object.values(S.metaErr)[0] || null };
  }
  /* A new session. Its queue starts empty unless it is the same account; up: this device's own history still has to
     be offered to the account (cleared by upDone once that pass has pulled and queued) */
  function start(tok, user, prev = A) {
    if (!prev || !prev.user || prev.user.id !== user.id) {
      OB = bare({});
      saveOB();
    }
    const owner = read('pdt-owner', null), other = !!owner && owner !== user.id;
    T.clear(S.timer);
    A = { token: tok, user, after: 0, up: !other }; S.dropped = 0; S.full = false; S.lastErr = null; S.metaErr = {}; S.wait = 0;
    // pdt-wipe outlives a reload: until the page has cleared the other account's history, every load clears it again
    if (other) write('pdt-wipe', owner);
    write('pdt-owner', user.id); saveA();
    if (S.ready()) takeLeft(user.id); // else once the page has loaded its lists (it calls takeLeft)
    if (other && S.onswitch) try { S.onswitch(owner, user); } catch (e) { console.warn('onswitch:', e); } // another account's data: set aside, never uploaded
    auth(user); changed();
    return user;
  }
  /* Deletes this account's last sign-out could not send, unless that hand is back here (undone or imported again) */
  function takeLeft(uid) {
    const left = read('pdt-leftdel', null);
    if (!left || !uid) return;
    const pd = S.pendingDels ? S.pendingDels() : [], back = id => S.getDoc && S.getDoc(id) && !pd.includes(id);
    if (left.uid === uid && Array.isArray(left.ids)) for (const id of left.ids) if (typeof id === 'string' && !back(id) && !OB[id]) { OB[id] = 'del'; bump(id); }
    ls.removeItem('pdt-leftdel'); saveOB(); if (Object.keys(OB).length) kick(2000);
  }
  const noCred = c => { if (!c) throw Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }); return c; }; // a prompt closed without a passkey
  const queued = id => !!OB[id];
  const needsUp = () => !!(A && A.up);
  function upDone(uid) { if (A && A.user.id === uid && A.up) { A.up = false; saveA(); } }
  async function signUp(name) {
    const o = await api('POST', '/api/auth/register/options', { name }, false);
    const c = noCred(await env.credentials.create({ publicKey: createOpts(o.options) }));
    const r = await api('POST', '/api/auth/register/verify', { cid: o.cid, response: credJSON(c) }, false);
    return start(r.token, r.user);
  }
  async function signIn() {
    const o = await api('POST', '/api/auth/login/options', {}, false);
    const c = noCred(await env.credentials.get({ publicKey: getOpts(o.options), mediation: 'optional' }));
    const r = await api('POST', '/api/auth/login/verify', { cid: o.cid, response: credJSON(c) }, false);
    return start(r.token, r.user);
  }
  async function addPasskey() {
    const o = await api('POST', '/api/auth/passkey/options', {});
    const c = noCred(await env.credentials.create({ publicKey: createOpts(o.options) }));
    return api('POST', '/api/auth/passkey/verify', { cid: o.cid, response: credJSON(c) });
  }
  /* Signing out keeps this device's history and drops what was still waiting to go up */
  async function signOut() {
    const me = A; if (!me) return;
    if (S.beforeOut) try { await S.beforeOut(); } catch (e) { /* best effort */ } // the page's waiting deletes and ledgers
    if (A === me && Object.keys(OB).length) await flush().catch(() => {}); // what waits here goes up first, if it can
    if (A !== me) return; // another account signed in meanwhile: it stays
    const dels = Object.keys(OB).filter(id => OB[id] === 'del'); // offline: kept for this account's next sign-in here
    if (dels.length) write('pdt-leftdel', { uid: me.user.id, ids: dels.slice(0, 5000) });
    try { await api('POST', '/api/auth/logout', {}); } catch (e) { /* the token goes either way */ }
    if (A === me) drop();
  }
  /* Google: the API sends back a Google URL; the page goes there and comes back with #acct=<grant> (sign-in),
     #acct-link=<grant> (link to the signed-in account) or #acct-err=<code>. Both are bound to this tab: a nonce kept
     in sessionStorage, its hash sent to start; a grant is paid out only against the nonce itself, so a link made in
     someone else's browser does nothing here. */
  async function config() { try { return await api('GET', '/api/config', undefined, false); } catch (e) { return null; } }
  async function googleUrl(link) {
    if (link && !A) throw new ApiError(401, 'auth');
    const ret = env.loc && /^\/[A-Za-z0-9_./-]{0,200}$/.test(env.loc.pathname) ? env.loc.pathname : '/';
    const nonce = b64u(env.crypto.getRandomValues(new Uint8Array(32)));
    const nh = b64u(await env.crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce)));
    try { env.ss.setItem('pdt-gnonce', nonce); } catch (e) { throw new ApiError(0, 'nonce'); } // no tab storage: the grant could not be redeemed
    return (await api('POST', '/api/auth/google/start', { nh, ret }, !!link)).url;
  }
  /* The hash Google's round trip left: { kind: 'in'|'linked'|'error', user?, code? } or null when there is none */
  async function fromHash(hash) {
    const m = /^#?(acct|acct-err|acct-link)=([A-Za-z0-9_-]{1,80})$/.exec(String(hash || ''));
    if (!m) return null;
    if (m[1] === 'acct-err') return { kind: 'error', code: m[2] };
    let nonce = null; try { nonce = env.ss.getItem('pdt-gnonce'); env.ss.removeItem('pdt-gnonce'); } catch (e) { /* none */ }
    if (!nonce) return { kind: 'error', code: 'nonce' };
    try {
      if (m[1] === 'acct-link') { if (!A) return { kind: 'error', code: 'auth' }; await api('POST', '/api/auth/google/link', { cid: m[2], nonce }); return { kind: 'linked' }; }
      const r = await api('POST', '/api/auth/grant', { cid: m[2], nonce }, false);
      return { kind: 'in', user: start(r.token, r.user) };
    } catch (e) { return { kind: 'error', code: e.code || 'grant' }; }
  }
  /* The account is gone; this device's history stays, and belongs to whoever signs in next */
  async function erase() { const me = A; await api('DELETE', '/api/me'); if (A === me && me) { ls.removeItem('pdt-owner'); ls.removeItem('pdt-leftdel'); drop(); } }
  const me = async () => { const was = A, r = await api('GET', '/api/me'); if (A && A === was && r && r.user && r.user.id === A.user.id) { A.user = Object.assign({}, A.user, r.user); saveA(); } return r; }; // the plan as it is now
  /* The account coach (facts only, ADR-016) and Stripe billing: checkout and portal answer { url } to open */
  const coach = (facts, level, signal) => api('POST', '/api/coach', { facts, level }, true, signal);
  const billing = (kind, body) => api('POST', '/api/billing/' + kind, body || {});

  /* ---------- hands and runs ---------- */
  function queue(id, op) {
    if (!A || typeof id !== 'string') return;
    OB[id] = op; bump(id); saveOB(); kick(1500);
  }
  /* Returns how many were queued, or -1 when the queue could not be saved (storage full): the caller tries again later */
  function queueAll(ids) { if (!A) return 0; let n = 0; for (const id of ids) if (typeof id === 'string' && !OB[id]) { OB[id] = 'set'; bump(id); n++; } const ok = saveOB(); kick(500); return ok ? n : -1; }
  function kick(ms) { if (!A || S.busy) return; T.clear(S.timer); S.timer = T.set(flush, Math.max(ms, S.wait)); }
  /* Send the outbox, deletes first (they make room in a full account). Stops on a network error (backoff up to a
     minute). A full account still takes edits of what it holds and as many new docs as fit; the rest wait for room.
     A call while a pass is running gets that pass (it sends whatever is queued by the time it ends). */
  function flush() {
    if (!A) return Promise.resolve();
    if (S.fp) return S.fpA === A ? S.fp : S.fp.then(flush); // another account's pass: this one follows it
    const me = A;
    S.fpA = me;
    S.fp = (async () => {
      await null; // S.fp is set before the pass starts
      try { await flushRun(); } finally {
        S.fp = null; S.fpA = null;
        if (A && A !== me && Object.keys(OB).length) kick(0); // the account changed meanwhile: its queue goes next
      }
    })();
    return S.fp;
  }
  /* A batch stays under the API's 1 MB request limit: ids up to about 800 KB of docs (at least one) */
  function cap(ids) {
    let n = 0, i = 0;
    for (; i < ids.length; i++) {
      const d = OB[ids[i]] === 'del' || !S.getDoc ? null : S.getDoc(ids[i]);
      n += d ? new TextEncoder().encode(JSON.stringify(d)).length + 40 : 40;
      if (n > 800000 && i > 0) break;
    }
    return ids.slice(0, i);
  }
  async function flushRun() {
    if (!A || S.busy) return;
    if (!S.ready()) { kick(1000); return; }
    const me = A, skip = new Set(); // new docs a full account had no room for, this pass
    S.busy = true; S.dropped = 0; changed(); // dropped: counted per pass
    const send = async list => { await api('POST', '/api/docs', { ops: list }); if (A !== me) throw new ApiError(0, 'switched'); };
    try {
      for (;;) {
        if (A !== me) break; // signed out or into another account: this pass is over
        const all = Object.keys(OB).filter(id => OB[id] === 'del' || !skip.has(id)), dels = all.filter(id => OB[id] === 'del');
        const ids = cap((dels.length ? dels : all).slice(0, BATCH));
        if (!ids.length) break;
        const ops = [], sent = new Map(), done = new Set(); // done: ids the account took (or that need nothing sent)
        for (const id of ids) {
          sent.set(id, [OB[id], GEN.get(id) || 0]);
          if (OB[id] === 'del') { ops.push({ id, del: 1 }); continue; }
          const d = S.getDoc ? S.getDoc(id) : null;
          if (d) ops.push({ id, data: d }); else done.add(id); // gone from this device since: nothing to send
        }
        let list = ops, freed = false;
        // what the account took (or that was dropped) leaves the queue, also when a later send fails
        const drain = () => { if (A !== me) return; for (const id of done) { const [op, g] = sent.get(id); if (OB[id] === op && (GEN.get(id) || 0) === g) delete OB[id]; } saveOB(); }; // queued again while sending: send again
        for (let k = 0; list.length && k < 3; k++) {
          try { await send(list); for (const o of list) done.add(o.id); S.wait = 0; if (!skip.size) { S.full = false; S.lastErr = null; } break; }
          catch (e) {
            if (e.code === 'account_full' && e.body) {
              // edits always fit; new docs up to the room left; the rest stay queued for a later pass
              S.full = true; S.lastErr = 'full';
              const live = new Set(Array.isArray(e.body.live) ? e.body.live : []), room = Math.max(0, e.body.room | 0);
              let n = 0; const next = [];
              for (const o of list) { if (o.del || live.has(o.id) || n++ < room) next.push(o); else skip.add(o.id); }
              if (next.length === list.length || k === 2) { for (const o of next) skip.add(o.id); break; } // no progress, or out of tries: they wait
              list = next; continue;
            }
            if (e.status !== 413 && e.status !== 400) throw e;
            // a malformed or oversized doc: one at a time, and only that one is dropped (the room it was given is free again)
            for (const o of list) {
              try { await send([o]); done.add(o.id); }
              catch (e2) {
                if (e2.code === 'account_full') { S.full = true; S.lastErr = 'full'; skip.add(o.id); continue; }
                if (e2.status !== 413 && e2.status !== 400) { drain(); throw e2; }
                done.add(o.id); S.dropped++; // refused as malformed or too large: dropped, and the page says so
                if (skip.size) freed = true;
              }
            }
            break;
          }
        }
        if (A !== me) break;
        if ((dels.length && S.full) || freed) { if (!freed) { S.full = false; S.lastErr = null; } skip.clear(); } // room was made
        drain(); changed();
      }
    } catch (e) {
      if (A === me && e.code !== 'switched') S.lastErr = e.code || 'error';
      if (A === me && e.status !== 401 && e.code !== 'switched') { S.wait = Math.min(60000, (S.wait || 1000) * 2); S.busy = false; kick(S.wait); }
    } finally { S.busy = false; changed(); }
  }
  /* What other devices changed since the last pull: { docs: [data], dels: [id], commit }. Docs still waiting in the
     outbox keep this device's copy. Call commit() once they are stored, or the next pull brings them again. */
  async function pull() {
    if (!A) return null;
    const me = A, last = new Map(); // id → its latest change across all pages
    let after = A.after || 0, more = false, resync = false, scan = !after; // scan: started at 0, so later pages skip the pruned check
    try {
      for (let i = 0; i < 400; i++) {
        let r;
        try { r = await api('GET', '/api/docs?after=' + after + (scan && after ? '&scan=1' : '')); }
        catch (e) { if (e.code !== 'resync' || !after || scan) throw e; after = 0; last.clear(); resync = true; scan = true; continue; } // missed deletes were pruned: start over
        if (A !== me) return null; // signed out or into another account meanwhile
        for (const d of r.docs) { last.delete(d.id); last.set(d.id, d); }
        after = r.next; more = !!r.more;
        if (!more) break;
      }
      if (A === me && S.lastErr && S.lastErr !== 'full') { S.lastErr = null; changed(); } // reached the account again
    } catch (e) { if (A === me) { S.lastErr = e.code || 'error'; changed(); } throw e; }
    const docs = [], dels = [], drop = new Map(); // queued saves the pulled copy replaces: id → its queue generation
    for (const d of last.values()) {
      if (OB[d.id]) { // a change of this device is waiting: it wins (a delete always), unless the pulled copy is newer
        if (OB[d.id] === 'del') continue;
        if (d.del) { // deleted elsewhere: only a copy newer than the deleted one comes back (as the API decides)
          const mine = S.getDoc ? S.getDoc(d.id) : null;
          if (mine && typeof d.stamp === 'string' && stampOf(mine) > d.stamp) continue;
        } else if (!S.keepRemote || !d.data || !S.keepRemote(d.data)) continue;
        drop.set(d.id, GEN.get(d.id) || 0);
      }
      if (d.del) dels.push(d.id); else if (d.data && d.data.id === d.id) docs.push(d.data);
    }
    // commit(): the page has stored these; only then does the cursor move past them
    // more: the account has changes past this pull's page limit; pull again
    // resync: the whole account was pulled again (deletes this device missed are gone from the feed), and live lists
    // every id the account still has, so the page can drop the rest
    const live = resync && !more ? new Set([...last.values()].filter(d => !d.del).map(d => d.id)) : null;
    // commit(kept): kept = the ids the page stored (all when left out); a queued save of this device that one of them
    // replaced is dropped only then, and only if it was not queued again meanwhile
    const gone = new Set(dels); // a delete the page always applies
    const commit = kept => {
      if (A !== me) return;
      let ch = false;
      for (const [id, g] of drop) if ((!kept || kept.has(id) || gone.has(id)) && OB[id] === 'set' && (GEN.get(id) || 0) === g) { delete OB[id]; ch = true; }
      if (ch) saveOB();
      A.after = after; saveA();
    };
    return { docs, dels, more, live, commit };
  }

  /* ---------- ledgers ---------- */
  /* All three ledgers in one read: { elo: { v, ver }, … } */
  const metaAll = () => api('GET', '/api/meta');
  /* Merge the server's copy into local (merge(local, remote) → merged), then write the result back unless it matches.
     cur: the copy from metaAll() when the caller already has it. A version conflict re-reads and merges again (five
     tries). Returns the merged ledger; throws when it could not be written (offline, refused, another account now). */
  const ok = k => { if (S.metaErr[k]) { delete S.metaErr[k]; changed(); } };
  async function syncMeta(k, local, merge, same, cur) {
    if (!A || !META.includes(k)) return local;
    const me = A, gone = () => { if (A !== me) throw new ApiError(0, 'switched'); };
    try {
      if (!cur) { const all = await metaAll(); gone(); cur = all[k] || { v: null, ver: 0 }; }
      let mine = local;
      for (let i = 0; i < 5; i++) {
        mine = cur.v ? merge(mine, cur.v) : mine;
        if (cur.v && same && same(mine, cur.v)) { ok(k); return mine; }
        try { await api('PUT', '/api/meta/' + k, { v: mine, ver: cur.ver }); gone(); ok(k); return mine; }
        catch (e) { gone(); if (e.status === 409 && e.body && e.body.cur) { cur = e.body.cur; continue; } throw e; }
      }
      throw new ApiError(409, 'conflict');
    } catch (e) { if (A === me) { S.metaErr[k] = e.code || 'error'; changed(); } throw e; }
  }

  if (A && Object.keys(OB).length) kick(2000); // a queue left from the last visit goes without waiting for a pull
  /* Another tab of this account queued changes: they go from here too (a repeat send changes nothing) */
  function mergeOutbox() {
    if (!A || moved()) return;
    const o = read('pdt-outbox', {}); let n = 0;
    if (o && typeof o === 'object' && !Array.isArray(o)) for (const id of Object.keys(o)) if ((o[id] === 'set' || o[id] === 'del') && !OB[id]) { OB[id] = o[id]; bump(id); n++; }
    if (n) { kick(2000); changed(); }
  }
  return { moved, mergeOutbox, takeLeft: () => { if (A) takeLeft(A.user.id); }, queued, status, signUp, signIn, config, googleUrl, fromHash, needsUp, upDone, metaAll, signOut, addPasskey, erase, me, coach, billing, queue, queueAll, flush, pull, syncMeta, S, ApiError,
    get user() { return A ? A.user : null; }, get enabled() { return !!base; }, get signedIn() { return !!A; } };
}

function apiBase() {
  try { const o = root.localStorage && root.localStorage.getItem('pdt-api'); if (o) return o; } catch (e) { /* none */ }
  const m = root.document && root.document.querySelector('meta[name="pt-api"]');
  return m ? m.getAttribute('content') || '' : '';
}

root.PT.CLOUD = { make, apiBase, b64u, unb64u, createOpts, getOpts, credJSON, BATCH, META };
})(typeof window !== 'undefined' ? window : globalThis);
