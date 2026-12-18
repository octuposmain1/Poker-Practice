/* Poker Trainer account and sync API (ADR-015): passkey sign-in, bearer sessions, and offline-first sync of hands,
   runs and the three ledgers. Every route answers JSON; errors are { error: code }. */
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';

export const LIMITS = {
  // docs can be lowered with the MAX_DOCS variable (tests)
  body: 1 << 20,          // bytes per request
  doc: 48 * 1024,         // bytes per hand or run
  batch: 50,              // docs per POST /api/docs
  docs: 20000,            // live docs per account
  pull: 500,              // docs per pull page
  pullBytes: 4 << 20,     // and bytes per pull page (at least one doc)
  meta: 512 * 1024,       // bytes per ledger
  name: 40,               // display name characters
  creds: 10,              // passkeys per account
};
export const META_KEYS = ['elo', 'ladder', 'daily'];
const CHALLENGE_MS = 5 * 60 * 1000, SESSION_MS = 180 * 24 * 3600 * 1000;
const ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/, RET_RE = /^\/[A-Za-z0-9_./-]{0,200}$/, NONCE_RE = /^[A-Za-z0-9_-]{43}$/;
/* Checks that run inside a write batch, so they hold however requests interleave: each inserts a NULL into guard when
   its condition is broken, which fails the batch (it rolls back as a whole). userGone first, capOver last. */
const userGone = (env, uid) => env.DB.prepare('INSERT INTO guard (cap, usr) SELECT 1, NULL WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = ?)').bind(uid);
/* live docs of an account, kept in counters.live by triggers (a COUNT reads every row: D1 bills each one) */
const liveCount = async (env, uid) => { const c = await env.DB.prepare('SELECT live FROM counters WHERE user = ?').bind(uid).first(); return c ? c.live : 0; };
const capOver = (env, sql, uid, max) => env.DB.prepare(`INSERT INTO guard (cap, usr) SELECT NULL, 1 WHERE (${sql}) > ?`).bind(uid, max);
const guardHit = e => { const m = String(e && e.message); return /guard\.usr/.test(m) ? 'usr' : /guard\.cap/.test(m) ? 'cap' : null; };
async function guarded(env, st, onCap) {
  try { return await env.DB.batch(st); }
  catch (e) { const g = guardHit(e); if (g === 'usr') fail(401, 'auth'); if (g === 'cap') onCap(); throw e; }
}
/* Which copy of a doc is newer, as text that sorts, in the app's order (docAhead): a run by hands played, then
   finished (no status counts as finished), then a summary, then last edit; a hand by its last edit */
const num = (x, w) => String(Math.max(0, Math.min(Number.isFinite(x) ? Math.floor(x) : 0, 10 ** w - 1))).padStart(w, '0');
function stampOf(d) {
  const ed = Math.max(Number.isFinite(d.t) ? d.t : 0, Number.isFinite(d.ed) ? d.ed : 0);
  return d.typ === 'run' ? `${num(d.hands, 7)}:${d.status === 'live' ? 0 : 1}:${d.summary ? 1 : 0}:${num(ed, 15)}` : `0000000:1:0:${num(ed, 15)}`;
}
const tombs = env => Math.max(1, Math.floor(+env.MAX_TOMBS) || 5000); // tombstones kept per account (MAX_TOMBS: tests)
const maxDocs = env => Math.min(LIMITS.docs, Math.max(1, Math.floor(+env.MAX_DOCS) || LIMITS.docs));

const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const rand = n => b64u(crypto.getRandomValues(new Uint8Array(n)));
const bytes = s => new TextEncoder().encode(s).length; // limits are in UTF-8 bytes
const sha = async s => b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

class HttpError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
const fail = (status, code) => { throw new HttpError(status, code); };

const origins = env => String(env.ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
function cors(req, env) {
  const o = req.headers.get('Origin');
  const h = { 'Vary': 'Origin' };
  if (o && origins(env).includes(o)) Object.assign(h, {
    'Access-Control-Allow-Origin': o,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Max-Age': '600',
  });
  return h;
}
const json = (body, status, extra) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra } });

async function body(req) {
  const n = +req.headers.get('Content-Length');
  if (n > LIMITS.body) fail(413, 'too_large');
  // read with a running count, so a body without Content-Length cannot be bigger than the limit either
  const rd = req.body ? req.body.getReader() : null, parts = [];
  let got = 0;
  if (rd) for (;;) { const { value, done } = await rd.read(); if (done) break; got += value.length; if (got > LIMITS.body) { rd.cancel().catch(() => {}); fail(413, 'too_large'); } parts.push(value); }
  const all = new Uint8Array(got); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  const t = new TextDecoder().decode(all);
  try { const v = JSON.parse(t || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) fail(400, 'bad_json'); return v; }
  catch (e) { if (e instanceof HttpError) throw e; fail(400, 'bad_json'); }
}

/* The page that asks: its origin must be listed, and its host is the passkey's domain (rpID) */
function site(req, env) {
  const o = req.headers.get('Origin');
  if (!o || !origins(env).includes(o)) fail(403, 'origin');
  return { origin: o, rp: new URL(o).hostname };
}

async function session(req, env) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.get('Authorization') || '');
  if (!m) fail(401, 'auth');
  const row = await env.DB.prepare('SELECT s.user, u.name, u.plan, s.hash FROM sessions s JOIN users u ON u.id = s.user WHERE s.hash = ? AND s.exp > ?').bind(await sha(m[1]), Date.now()).first();
  if (!row) fail(401, 'auth');
  return row;
}
async function newSession(env, user) {
  const tok = rand(32), now = Date.now();
  await guarded(env, [
    env.DB.prepare('DELETE FROM sessions WHERE exp < ?').bind(now), // expired ones go when a new one is made
    userGone(env, user), // the account was deleted meanwhile
    env.DB.prepare('INSERT INTO sessions (hash, user, created, exp) VALUES (?, ?, ?, ?)').bind(await sha(tok), user, now, now + SESSION_MS),
  ], () => {});
  return tok;
}
async function takeChallenge(env, id, kind, s) {
  if (typeof id !== 'string' || !ID_RE.test(id)) fail(400, 'challenge');
  const c = await env.DB.prepare('DELETE FROM challenges WHERE id = ? RETURNING *').bind(id).first(); // single use
  if (!c || c.kind !== kind || c.exp < Date.now() || c.origin !== s.origin) fail(400, 'challenge');
  return c;
}
async function putChallenge(env, kind, challenge, s, user = null, name = null) {
  const id = rand(16), now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM challenges WHERE exp < ?').bind(now - 3600000), // an hour late: a slow sign-in still gets its own expiry message
    env.DB.prepare('INSERT INTO challenges (id, challenge, kind, user, name, rp, origin, exp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, challenge, kind, user, name, s.rp, s.origin, now + CHALLENGE_MS),
  ]);
  return id;
}
const cleanName = n => { const s = String(n == null ? '' : n).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, LIMITS.name); if (!s) fail(400, 'name'); return s; };
const credOf = r => ({ id: r.id, publicKey: unb64u(r.pubkey), counter: r.counter, transports: r.transports ? JSON.parse(r.transports) : undefined });

/* ---------- passkeys ---------- */
async function registerOptions(req, env, user) {
  const s = site(req, env), b = await body(req);
  let uid, name, exclude = [];
  if (user) {
    uid = user.user; name = user.name;
    const rows = (await env.DB.prepare('SELECT id, transports FROM creds WHERE user = ?').bind(uid).all()).results;
    if (rows.length >= LIMITS.creds) fail(400, 'too_many_passkeys');
    exclude = rows.map(r => ({ id: r.id, transports: r.transports ? JSON.parse(r.transports) : undefined }));
  } else { uid = rand(16); name = cleanName(b.name); }
  const opts = await generateRegistrationOptions({
    rpName: env.RP_NAME || 'Poker Trainer', rpID: s.rp, userName: name, userDisplayName: name,
    userID: new TextEncoder().encode(uid), attestationType: 'none', excludeCredentials: exclude,
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
  });
  const cid = await putChallenge(env, user ? 'add' : 'reg', opts.challenge, s, uid, name);
  return { cid, options: opts };
}
async function registerVerify(req, env, user) {
  const s = site(req, env), b = await body(req);
  const c = await takeChallenge(env, b.cid, user ? 'add' : 'reg', s);
  if (user && c.user !== user.user) fail(400, 'challenge');
  let v;
  try { v = await verifyRegistrationResponse({ response: b.response, expectedChallenge: c.challenge, expectedOrigin: s.origin, expectedRPID: s.rp, requireUserVerification: false }); }
  catch (e) { fail(400, 'passkey'); }
  if (!v.verified || !v.registrationInfo) fail(400, 'passkey');
  const cr = v.registrationInfo.credential, now = Date.now();
  if (await env.DB.prepare('SELECT 1 FROM creds WHERE id = ?').bind(cr.id).first()) fail(409, 'passkey_exists');
  if (user && (await env.DB.prepare('SELECT COUNT(*) AS n FROM creds WHERE user = ?').bind(user.user).first()).n >= LIMITS.creds) fail(400, 'too_many_passkeys');
  const st = [];
  if (!user) st.push(env.DB.prepare('INSERT INTO users (id, name, created) VALUES (?, ?, ?)').bind(c.user, c.name, now));
  else st.push(userGone(env, c.user)); // the account was deleted meanwhile
  st.push(env.DB.prepare('INSERT INTO creds (id, user, pubkey, counter, transports, rp, created) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(cr.id, c.user, b64u(cr.publicKey), cr.counter || 0, cr.transports ? JSON.stringify(cr.transports) : null, s.rp, now));
  if (user) st.push(capOver(env, 'SELECT COUNT(*) FROM creds WHERE user = ?', c.user, LIMITS.creds)); // two adds at once
  await guarded(env, st, () => fail(400, 'too_many_passkeys'));
  if (user) return { ok: true };
  return { token: await newSession(env, c.user), user: { id: c.user, name: c.name, plan: 'free' } };
}
async function loginOptions(req, env) {
  const s = site(req, env);
  const opts = await generateAuthenticationOptions({ rpID: s.rp, userVerification: 'preferred', allowCredentials: [] });
  return { cid: await putChallenge(env, 'login', opts.challenge, s), options: opts };
}
async function loginVerify(req, env) {
  const s = site(req, env), b = await body(req);
  const c = await takeChallenge(env, b.cid, 'login', s);
  const id = b.response && b.response.id;
  if (typeof id !== 'string' || id.length > 1400) fail(400, 'passkey');
  const row = await env.DB.prepare('SELECT * FROM creds WHERE id = ? AND rp = ?').bind(id, s.rp).first();
  if (!row) fail(401, 'unknown_passkey');
  let v;
  try { v = await verifyAuthenticationResponse({ response: b.response, expectedChallenge: c.challenge, expectedOrigin: s.origin, expectedRPID: s.rp, credential: credOf(row), requireUserVerification: false }); }
  catch (e) { fail(401, 'passkey'); }
  if (!v.verified) fail(401, 'passkey');
  await env.DB.prepare('UPDATE creds SET counter = MAX(counter, ?), used = ? WHERE id = ?').bind(v.authenticationInfo.newCounter, Date.now(), row.id).run();
  const u = await env.DB.prepare('SELECT id, name, plan FROM users WHERE id = ?').bind(row.user).first();
  if (!u) fail(401, 'unknown_passkey');
  return { token: await newSession(env, u.id), user: u };
}

/* ---------- Google (OAuth code flow with PKCE, no Google script on the page, ADR-015) ----------
   start: the page asks for a Google URL (with its token when linking Google to the signed-in account) and goes there.
   callback: Google sends the browser back here; the code is swapped for an ID token on a direct channel, the account is
   found or made, and the browser returns to the page with a one-minute grant id in the hash (#acct=…).
   grant: the page swaps the grant for a session token. */
const G_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth', G_TOKEN = 'https://oauth2.googleapis.com/token';
const G_ISS = ['https://accounts.google.com', 'accounts.google.com'];
const googleOn = env => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
const cbUrl = req => new URL('/api/auth/google/callback', req.url).href;
/* nh: SHA-256 (base64url) of a nonce the page keeps in sessionStorage. The grant is only paid out against the nonce
   itself, so a grant or callback link sent to someone else's browser signs nobody in (login CSRF). ret: page path. */
async function googleStart(req, env, user) {
  if (!googleOn(env)) fail(404, 'google_off');
  const s = site(req, env), b = await body(req), verifier = rand(48);
  const ret = typeof b.ret === 'string' && RET_RE.test(b.ret) && !b.ret.includes('..') && !b.ret.startsWith('//') ? b.ret : '/';
  if (!(typeof b.nh === 'string' && NONCE_RE.test(b.nh))) fail(400, 'nonce'); // linking too: bound to the tab that asked
  const chal = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = rand(16), now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM challenges WHERE exp < ?').bind(now - 3600000),
    env.DB.prepare('INSERT INTO challenges (id, challenge, kind, user, rp, origin, exp, nonce, ret) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(state, verifier, user ? 'glink' : 'google', user ? user.user : null, s.rp, s.origin, now + CHALLENGE_MS, b.nh, ret),
  ]);
  const q = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: cbUrl(req), response_type: 'code', scope: 'openid profile',
    state, code_challenge: chal, code_challenge_method: 'S256', prompt: 'select_account' });
  return { url: G_AUTH + '?' + q };
}
function jwtBody(t) {
  const p = String(t || '').split('.');
  if (p.length !== 3) return null;
  try { const b = JSON.parse(new TextDecoder().decode(unb64u(p[1]))); return b && typeof b === 'object' ? b : null; } catch (e) { return null; }
}
const back = (c, hash) => new Response(null, { status: 302, headers: { Location: c.origin + (c.ret && RET_RE.test(c.ret) ? c.ret : '/') + '#' + hash, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
async function googleCallback(req, env) {
  const q = new URL(req.url).searchParams, state = q.get('state') || '';
  if (!ID_RE.test(state)) fail(400, 'challenge');
  const c = await env.DB.prepare('DELETE FROM challenges WHERE id = ? RETURNING *').bind(state).first();
  if (!c || (c.kind !== 'google' && c.kind !== 'glink')) fail(400, 'challenge');
  if (c.exp < Date.now()) return back(c, 'acct-err=challenge'); // too long on Google's screens: back to the page
  if (!q.get('code')) return back(c, 'acct-err=cancelled');
  // GOOGLE_TOKEN_URL is for tests only
  let tj = null;
  try { // Google unreachable or answering garbage: back to the page with an error, never a bare error page here
    const r = await fetch(env.GOOGLE_TOKEN_URL || G_TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: q.get('code'), client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: cbUrl(req), grant_type: 'authorization_code', code_verifier: c.challenge }) });
    tj = r.ok ? await r.json() : null;
  } catch (e) { tj = null; }
  if (!tj || !tj.id_token) return back(c, 'acct-err=google');
  // straight from Google's token endpoint over TLS, so its signature need not be checked (OIDC Core 3.1.3.7)
  const b = jwtBody(tj.id_token), nowS = Date.now() / 1000;
  if (!b || !G_ISS.includes(b.iss) || b.aud !== env.GOOGLE_CLIENT_ID || !(b.exp > nowS) || typeof b.sub !== 'string' || !b.sub) return back(c, 'acct-err=google');
  // a link left by an account deleted meanwhile counts as none (and is cleared, so the Google account can start over)
  let known = await env.DB.prepare("SELECT i.user, u.id AS live FROM idents i LEFT JOIN users u ON u.id = i.user WHERE i.provider = 'google' AND i.sub = ?").bind(b.sub).first();
  if (known && !known.live) { await env.DB.prepare("DELETE FROM idents WHERE provider = 'google' AND sub = ? AND user = ?").bind(b.sub, known.user).run(); known = null; }
  let uid;
  if (c.kind === 'glink') {
    if (known && known.user !== c.user) return back(c, 'acct-err=google_taken');
    // nothing is linked here: the page finishes it with its token and its nonce (POST /api/auth/google/link)
    const lid = rand(16);
    await env.DB.prepare('INSERT INTO challenges (id, challenge, kind, user, name, rp, origin, exp, nonce) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lid, '-', 'linkgrant', c.user, b.sub, c.rp, c.origin, Date.now() + 60000, c.nonce).run();
    return back(c, 'acct-link=' + lid);
  }
  if (known) uid = known.user;
  else {
    uid = rand(16);
    const name = String(b.given_name || 'Player').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, LIMITS.name) || 'Player';
    try {
      await env.DB.batch([
        env.DB.prepare('INSERT INTO users (id, name, created) VALUES (?, ?, ?)').bind(uid, name, Date.now()),
        env.DB.prepare("INSERT INTO idents (provider, sub, user, created) VALUES ('google', ?, ?, ?)").bind(b.sub, uid, Date.now()),
      ]);
    } catch (e) { // two first sign-ins at once: the other made the account (the batch rolled back)
      const again = await env.DB.prepare("SELECT user FROM idents WHERE provider = 'google' AND sub = ?").bind(b.sub).first();
      if (!again) throw e;
      uid = again.user;
    }
  }
  const gid = rand(16);
  await env.DB.prepare('INSERT INTO challenges (id, challenge, kind, user, rp, origin, exp, nonce) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(gid, '-', 'grant', uid, c.rp, c.origin, Date.now() + 60000, c.nonce).run();
  return back(c, 'acct=' + gid);
}
async function googleLink(req, env, u) {
  const s = site(req, env), b = await body(req);
  if (typeof b.nonce !== 'string' || b.nonce.length > 100) fail(400, 'nonce');
  const c = await takeChallenge(env, b.cid, 'linkgrant', s);
  if (c.user !== u.user || !c.nonce || c.nonce !== await sha(b.nonce)) fail(400, 'nonce');
  const known = await env.DB.prepare("SELECT user FROM idents WHERE provider = 'google' AND sub = ?").bind(c.name).first();
  if (known && known.user !== u.user) fail(409, 'google_taken');
  if (!known) {
    try { await guarded(env, [userGone(env, u.user), env.DB.prepare("INSERT INTO idents (provider, sub, user, created) VALUES ('google', ?, ?, ?)").bind(c.name, u.user, Date.now())], () => {}); }
    catch (e) { if (/UNIQUE constraint/i.test(String(e && e.message))) fail(409, 'google_taken'); throw e; } // linked elsewhere meanwhile
  }
  return { ok: true };
}
async function grant(req, env) {
  const s = site(req, env), b = await body(req);
  if (typeof b.nonce !== 'string' || b.nonce.length > 100) fail(400, 'nonce');
  const c = await takeChallenge(env, b.cid, 'grant', s);
  if (!c.nonce || c.nonce !== await sha(b.nonce)) fail(400, 'nonce');
  const u = await env.DB.prepare('SELECT id, name, plan FROM users WHERE id = ?').bind(c.user).first();
  if (!u) fail(401, 'auth');
  return { token: await newSession(env, u.id), user: u };
}

/* ---------- sync ---------- */
async function pull(req, env, u) {
  const q = new URL(req.url).searchParams, a = +q.get('after'), after = Number.isFinite(a) && a > 0 ? Math.floor(a) : 0;
  // a device that last pulled before tombstones it never saw were pruned starts again from 0 (live docs only)
  // scan=1: a later page of a pull that started at 0, which needs no tombstones it missed
  const c = after && q.get('scan') !== '1' ? await env.DB.prepare('SELECT pruned FROM counters WHERE user = ?').bind(u.user).first() : null;
  if (c && after < c.pruned) fail(410, 'resync');
  // tombstones come from 0 too: a device signing in may hold its own copies of hands deleted elsewhere
  const rows = (await env.DB.prepare('SELECT id, typ, t, data, del, seq, stamp FROM docs WHERE user = ? AND seq > ? ORDER BY seq LIMIT ?').bind(u.user, after, LIMITS.pull + 1).all()).results;
  let more = rows.length > LIMITS.pull; if (more) rows.length = LIMITS.pull;
  let n = 0, i = 0; // and under pullBytes: the rest comes with the next page
  for (; i < rows.length; i++) { n += rows[i].data ? rows[i].data.length : 0; if (n > LIMITS.pullBytes && i > 0) break; }
  if (i < rows.length) { rows.length = i; more = true; }
  return { docs: rows.map(r => r.del ? { id: r.id, del: 1, stamp: r.stamp } : { id: r.id, data: JSON.parse(r.data) }), next: rows.length ? rows[rows.length - 1].seq : after, more };
}
/* ops: [{ id, data }] to save, [{ id, del: 1 }] to delete. One atomic batch; seq goes up by one per op. */
async function push(req, env, u) {
  const b = await body(req), ops = b.ops;
  if (!Array.isArray(ops) || !ops.length || ops.length > LIMITS.batch) fail(400, 'ops');
  const seen = new Set();
  let rows = [];
  for (const o of ops) {
    if (!o || typeof o.id !== 'string' || !ID_RE.test(o.id) || seen.has(o.id)) fail(400, 'ops');
    seen.add(o.id);
    if (o.del) { rows.push({ id: o.id, del: 1 }); continue; }
    const d = o.data;
    if (!d || typeof d !== 'object' || Array.isArray(d) || d.id !== o.id) fail(400, 'ops');
    const s = JSON.stringify(d);
    if (bytes(s) > LIMITS.doc) fail(413, 'doc_too_large');
    const typ = typeof d.typ === 'string' ? d.typ.slice(0, 16) : null;
    rows.push({ id: o.id, typ, t: Number.isFinite(d.t) ? Math.floor(d.t) : null, data: s, stamp: stampOf(d), roll: typ !== 'run' && !d.star ? 1 : 0 });
  }
  let adds = rows.filter(r => !r.del), dels = rows.filter(r => r.del);
  const cur = new Map(); // what the account holds of these: a stale save (an older copy than the account's) changes nothing
  if (adds.length) for (const r of (await env.DB.prepare(`SELECT id, del, stamp FROM docs WHERE user = ? AND id IN (${adds.map(() => '?').join(',')})`).bind(u.user, ...adds.map(r => r.id)).all()).results) cur.set(r.id, r);
  const stale = r => { const c = cur.get(r.id); return !!c && c.stamp != null && (r.stamp < c.stamp || (r.stamp === c.stamp && c.del === 1)); };
  if (adds.some(stale)) { adds = adds.filter(r => !stale(r)); rows = rows.filter(r => r.del || !stale(r)); if (!rows.length) return { ok: true, n: 0 }; }
  if (dels.length) { // a delete of something never synced leaves no tombstone
    const have = new Set((await env.DB.prepare(`SELECT id FROM docs WHERE user = ? AND del = 0 AND id IN (${dels.map(() => '?').join(',')})`).bind(u.user, ...dels.map(r => r.id)).all()).results.map(r => r.id));
    dels = dels.filter(r => have.has(r.id));
    rows = adds.concat(dels);
    if (!rows.length) return { ok: true, n: 0 };
  }
  if (adds.length) {
    const n = await liveCount(env, u.user);
    // edits of live docs take no room; deletes in the same batch make room. When full, say which of these are edits
    // (live: always accepted) and how many new ones fit (room), so the page can send just those.
    if (n + adds.length > maxDocs(env)) {
      const la = adds.filter(r => cur.has(r.id) && cur.get(r.id).del === 0).map(r => r.id), ld = dels.map(r => r.id); // dels: only live ones are left
      let over = n + adds.length - la.length - ld.length - maxDocs(env);
      let gone = 0;
      if (over > 0) { // full: the oldest unstarred hands roll off (Elo and the ladder keep their own ledgers), not sessions.
        // Oldest across the account and this batch: a new hand older than everything kept is skipped, never sent in
        // to push a newer one out (uploads go newest first).
        const mine = new Set(rows.map(r => r.id)), isLive = new Set(la);
        const db = (await env.DB.prepare('SELECT id, t FROM docs WHERE user = ? AND roll = 1 ORDER BY t LIMIT ?')
          .bind(u.user, over + mine.size).all()).results.filter(r => !mine.has(r.id)).map(r => ({ id: r.id, t: r.t || 0, db: 1 }));
        const inc = adds.filter(r => r.roll && !isLive.has(r.id)).map(r => ({ id: r.id, t: r.t || 0 }));
        // only while some unstarred hand stays: a batch with nowhere to go is refused (account_full), never dropped
        const out = (db.length + inc.length > over ? db.concat(inc).sort((x, y) => x.t - y.t) : db).slice(0, over);
        const skip = new Set(out.filter(x => !x.db).map(x => x.id));
        rows = rows.filter(r => !skip.has(r.id));
        for (const x of out) if (x.db) { rows.push({ id: x.id, del: 1 }); dels.push({ id: x.id, del: 1 }); gone++; }
        over -= out.length;
      }
      if (over > 0) return json({ error: 'account_full', live: la, room: Math.max(0, maxDocs(env) - n + ld.length + gone) }, 413);
      if (!rows.length) return { ok: true, n: 0 };
    }
  }
  const st = [userGone(env, u.user), env.DB.prepare('INSERT INTO counters (user, seq) VALUES (?, 0) ON CONFLICT (user) DO NOTHING').bind(u.user)];
  // a save older than the account's copy (an offline edit sent late) leaves the newer one; a delete always lands and
  // keeps the stamp of what it deleted, so only a newer copy brings it back (a retried save of the deleted one does not)
  rows.forEach((r, i) => st.push(env.DB.prepare(
    `INSERT INTO docs (user, id, typ, t, data, del, seq, stamp, roll) VALUES (?1, ?2, ?3, ?4, ?5, ?6, (SELECT seq FROM counters WHERE user = ?1) + ?7, ?8, ?9)
     ON CONFLICT (user, id) DO UPDATE SET typ = excluded.typ, t = excluded.t, data = excluded.data, del = excluded.del, seq = excluded.seq, roll = excluded.roll, stamp = ${r.del ? 'docs.stamp' : 'excluded.stamp'}
     ${r.del ? '' : 'WHERE docs.stamp IS NULL OR excluded.stamp > docs.stamp OR (docs.del = 0 AND excluded.stamp = docs.stamp)'}`)
    .bind(u.user, r.id, r.del ? null : r.typ, r.del ? null : r.t, r.del ? null : r.data, r.del ? 1 : 0, i + 1, r.del ? null : r.stamp, r.del ? 0 : r.roll)));
  st.push(env.DB.prepare('UPDATE counters SET seq = seq + ? WHERE user = ?').bind(rows.length, u.user));
  if (adds.length) st.push(capOver(env, 'SELECT live FROM counters WHERE user = ?', u.user, maxDocs(env))); // another push took the room meanwhile
  await guarded(env, st, () => fail(503, 'busy')); // the device tries again and gets the full answer
  if (dels.length) { // keep the newest TOMBSTONES deletes; older ones go, and devices that missed them resync
    const old = await env.DB.prepare('SELECT seq FROM docs WHERE user = ? AND del = 1 ORDER BY seq DESC LIMIT 1 OFFSET ?').bind(u.user, tombs(env)).first();
    if (old) await env.DB.batch([
      env.DB.prepare('DELETE FROM docs WHERE user = ? AND del = 1 AND seq <= ?').bind(u.user, old.seq),
      env.DB.prepare('UPDATE counters SET pruned = MAX(pruned, ?) WHERE user = ?').bind(old.seq, u.user),
    ]);
  }
  return { ok: true, n: rows.length };
}
async function metaGet(req, env, u) {
  const rows = (await env.DB.prepare('SELECT k, v, ver FROM meta WHERE user = ?').bind(u.user).all()).results;
  const out = {}; for (const r of rows) out[r.k] = { v: JSON.parse(r.v), ver: r.ver };
  return out;
}
/* Optimistic: the write lands only on the version the client read (0 = none yet); 409 returns the current copy to merge */
async function metaPut(req, env, u, k) {
  if (!META_KEYS.includes(k)) fail(404, 'not_found');
  const b = await body(req), ver = b.ver;
  if (!Number.isInteger(ver) || ver < 0 || !b.v || typeof b.v !== 'object' || Array.isArray(b.v)) fail(400, 'meta');
  const s = JSON.stringify(b.v);
  if (bytes(s) > LIMITS.meta) fail(413, 'too_large');
  const w = ver === 0
    ? env.DB.prepare('INSERT INTO meta (user, k, v, ver) VALUES (?, ?, ?, 1) ON CONFLICT (user, k) DO NOTHING').bind(u.user, k, s)
    : env.DB.prepare('UPDATE meta SET v = ?, ver = ver + 1 WHERE user = ? AND k = ? AND ver = ?').bind(s, u.user, k, ver);
  const r = (await guarded(env, [userGone(env, u.user), w], () => {}))[1];
  if (!r.meta.changes) {
    const cur = await env.DB.prepare('SELECT v, ver FROM meta WHERE user = ? AND k = ?').bind(u.user, k).first();
    return json({ error: 'conflict', cur: cur ? { v: JSON.parse(cur.v), ver: cur.ver } : { v: null, ver: 0 } }, 409);
  }
  return { ok: true, ver: ver + 1 };
}

async function me(req, env, u) {
  const r = { n: await liveCount(env, u.user) };
  const k = (await env.DB.prepare('SELECT COUNT(*) AS n FROM creds WHERE user = ?').bind(u.user).first()).n;
  const g = await env.DB.prepare("SELECT 1 FROM idents WHERE user = ? AND provider = 'google'").bind(u.user).first();
  return { user: { id: u.user, name: u.name, plan: u.plan }, docs: r.n, passkeys: k, google: !!g, limits: { docs: maxDocs(env) } };
}
async function logout(req, env, u) { await env.DB.prepare('DELETE FROM sessions WHERE hash = ?').bind(u.hash).run(); return { ok: true }; }
async function erase(req, env, u) {
  await env.DB.batch(['docs', 'meta', 'counters', 'sessions', 'creds', 'challenges', 'idents'].map(t => env.DB.prepare(`DELETE FROM ${t} WHERE user = ?`).bind(u.user))
    .concat(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(u.user)));
  return { ok: true };
}

async function route(req, env) {
  const { pathname: p } = new URL(req.url), m = req.method;
  if (m === 'POST' && p === '/api/auth/register/options') return registerOptions(req, env, null);
  if (m === 'POST' && p === '/api/auth/register/verify') return registerVerify(req, env, null);
  if (m === 'POST' && p === '/api/auth/login/options') return loginOptions(req, env);
  if (m === 'POST' && p === '/api/auth/login/verify') return loginVerify(req, env);
  if (m === 'GET' && p === '/api/health') return { ok: true };
  if (m === 'GET' && p === '/api/config') return { google: googleOn(env) };
  if (m === 'POST' && p === '/api/auth/google/start' && !req.headers.get('Authorization')) return googleStart(req, env, null);
  if (m === 'GET' && p === '/api/auth/google/callback') return googleCallback(req, env);
  if (m === 'POST' && p === '/api/auth/grant') return grant(req, env);
  const u = await session(req, env);
  if (m === 'POST' && p === '/api/auth/passkey/options') return registerOptions(req, env, u);
  if (m === 'POST' && p === '/api/auth/passkey/verify') return registerVerify(req, env, u);
  if (m === 'POST' && p === '/api/auth/google/start') return googleStart(req, env, u);
  if (m === 'POST' && p === '/api/auth/google/link') return googleLink(req, env, u);
  if (m === 'POST' && p === '/api/auth/logout') return logout(req, env, u);
  if (m === 'GET' && p === '/api/me') return me(req, env, u);
  if (m === 'DELETE' && p === '/api/me') return erase(req, env, u);
  if (m === 'GET' && p === '/api/docs') return pull(req, env, u);
  if (m === 'POST' && p === '/api/docs') return push(req, env, u);
  if (m === 'GET' && p === '/api/meta') return metaGet(req, env, u);
  const mk = /^\/api\/meta\/([a-z]+)$/.exec(p);
  if (m === 'PUT' && mk) return metaPut(req, env, u, mk[1]);
  fail(404, 'not_found');
}

export default {
  async fetch(req, env) {
    const h = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: h['Access-Control-Allow-Origin'] ? 204 : 403, headers: h });
    try {
      const r = await route(req, env);
      if (r instanceof Response) { for (const [k, v] of Object.entries(h)) r.headers.set(k, v); return r; }
      return json(r, 200, h);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code }, e.status, h);
      if (/UNIQUE constraint/i.test(String(e && e.message))) return json({ error: 'conflict' }, 409, h); // two requests raced for the same row
      console.error(e);
      return json({ error: 'server' }, 500, h);
    }
  },
};
