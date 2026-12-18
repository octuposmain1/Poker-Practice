/* The account and sync API (api/, ADR-015) on a local Worker (wrangler dev, local D1), plus a two-device browser run:
   passkey sign-up on one device, sign-in on another, hands/ledgers/deletes syncing both ways.
   Needs `npm install` in api/ and Playwright; skips (exit 0) without them.
   node tests/t_api.mjs            everything
   node tests/t_api.mjs http       the HTTP checks only */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), API = path.join(ROOT, 'api');
const WIN = process.platform === 'win32', WR = path.join(API, 'node_modules', '.bin', WIN ? 'wrangler.cmd' : 'wrangler');
if (!fs.existsSync(WR)) { console.log('SKIP: run npm install in api/ first'); process.exit(0); }
const only = process.argv[2];
const APORT = 8788, WPORT = 8093, ORIGIN = `http://localhost:${WPORT}`, BASE = `http://localhost:${APORT}`;
let pass = 0, failN = 0;
const ok = (c, m) => { if (c) { pass++; console.log('PASS ' + m); } else { failN++; console.log('FAIL ' + m); } };
const t0 = Date.now(), procs = [];
const kill = () => { for (const p of procs) try { if (WIN) spawnSync('taskkill', ['/pid', String(p.pid), '/t', '/f']); else process.kill(-p.pid, 'SIGTERM'); } catch (e) { /* gone */ } };
process.on('exit', kill);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_PROXY: [process.env.NO_PROXY, '127.0.0.1,localhost'].filter(Boolean).join(','), no_proxy: [process.env.no_proxy, '127.0.0.1,localhost'].filter(Boolean).join(',') };
function run(cmd, args, opts) { return new Promise((res, rej) => { const p = spawn(cmd, args, { cwd: API, env, shell: WIN, ...opts }); let o = ''; p.stdout.on('data', d => o += d); p.stderr.on('data', d => o += d); p.on('exit', c => c ? rej(new Error(o)) : res(o)); }); }
async function waitUrl(u, ms = 60000) { const end = Date.now() + ms; while (Date.now() < end) { try { const r = await fetch(u); if (r.ok) return true; } catch (e) { /* not yet */ } await sleep(300); } return false; }

const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'ptapi-'));
process.on('exit', () => { try { fs.rmSync(persist, { recursive: true, force: true }); } catch (e) { /* in use */ } });
await run(WR, ['d1', 'migrations', 'apply', 'poker-practice-db', '--local', '--persist-to', persist]);
/* A stand-in for Google's token endpoint: answers any code with an ID token for subject "g-<code>" */
import http from 'node:http';
const GPORT = 8794, GCID = 'test-client.apps.googleusercontent.com';
const jwt = b => ['{"alg":"none"}', JSON.stringify(b), 'sig'].map(x => Buffer.from(x).toString('base64url')).join('.');
const gsrv = http.createServer((q, r) => { let d = ''; q.on('data', c => d += c); q.on('end', () => {
  const f = new URLSearchParams(d), code = f.get('code') || '';
  if (code === 'down') { q.socket.destroy(); return; }
  if (code === 'junk') { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end('<html>'); return; }
  const ok2 = f.get('client_secret') === 'sec' && f.get('code_verifier') && f.get('grant_type') === 'authorization_code';
  const body = code === 'bad' || !ok2 ? { error: 'invalid_grant' } : { id_token: jwt({ iss: 'https://accounts.google.com', aud: code === 'aud' ? 'other' : GCID, sub: 'g-' + code, given_name: 'Gina', exp: Date.now() / 1000 + 600 }) };
  r.writeHead(body.error ? 400 : 200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(body)); }); }).listen(GPORT);
process.on('exit', () => gsrv.close());
const wd = spawn(WR, ['dev', '--port', String(APORT), '--ip', '127.0.0.1', '--persist-to', persist, '--var', `ORIGINS:${ORIGIN}`, '--var', `GOOGLE_CLIENT_ID:${GCID}`, '--var', 'GOOGLE_CLIENT_SECRET:sec', '--var', 'MAX_DOCS:600', '--var', 'MAX_TOMBS:3', '--var', `GOOGLE_TOKEN_URL:http://127.0.0.1:${GPORT}/token`, '--show-interactive-dev-session=false'], { cwd: API, env, detached: !WIN, shell: WIN });
procs.push(wd); let wlog = ''; wd.stdout.on('data', d => wlog += d); wd.stderr.on('data', d => wlog += d);
if (!await waitUrl(BASE + '/api/health')) { console.log(wlog); console.log('FAIL the local Worker did not start'); process.exit(1); }

const call = (method, p, body, h = {}) => fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...h }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
  .then(async r => ({ s: r.status, h: r.headers, j: await r.json().catch(() => null) }));

/* ---------- 1 HTTP ---------- */
{
  const pre = await fetch(BASE + '/api/docs', { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' } });
  ok(pre.status === 204 && pre.headers.get('access-control-allow-origin') === ORIGIN, '1 preflight from the listed site');
  const bad = await fetch(BASE + '/api/docs', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  ok(bad.status === 403 && !bad.headers.get('access-control-allow-origin'), '1 preflight from another site refused');
  ok((await call('GET', '/api/me')).s === 401, '1 /api/me needs a token');
  ok((await call('GET', '/api/docs', undefined, { Authorization: 'Bearer ' + 'x'.repeat(43) })).s === 401, '1 an unknown token is refused');
  ok((await call('POST', '/api/auth/register/options', { name: 'A' }, { Origin: 'https://evil.example' })).s === 403, '1 sign-up from another site refused');
  ok((await call('POST', '/api/auth/register/options', { name: '  ' })).j.error === 'name', '1 an empty name is refused');
  ok((await call('POST', '/api/auth/register/options', '{bad')).j.error === 'bad_json', '1 bad JSON is refused');
  const o = await call('POST', '/api/auth/register/options', { name: 'Ann<b>' });
  ok(o.s === 200 && o.j.options.rp.id === 'localhost' && o.j.options.user.name === 'Annb' && o.j.options.authenticatorSelection.residentKey === 'required', '1 sign-up options: rp localhost, name cleaned, discoverable passkey');
  ok((await call('POST', '/api/auth/register/verify', { cid: o.j.cid, response: { id: 'x', rawId: 'x', type: 'public-key', response: {} } })).j.error === 'passkey', '1 a forged passkey is refused');
  ok((await call('POST', '/api/auth/register/verify', { cid: o.j.cid, response: {} })).j.error === 'challenge', '1 a challenge works once');
  ok((await call('GET', '/api/config')).j.google === true, '1 config says Google is on');
  ok((await call('POST', '/api/auth/grant', { cid: 'nope', nonce: 'x' })).j.error === 'challenge', '1 an unknown grant is refused');
  const cb = await fetch(BASE + '/api/auth/google/callback?state=nope&code=x', { redirect: 'manual' });
  ok(cb.status === 400, '1 Google callback with an unknown state is refused');
  ok((await call('GET', '/api/nope', undefined)).s === 401 && (await call('POST', '/api/auth/nope', {})).s === 401, '1 unknown routes behind the token');
}

/* ---------- Google round trip (the stand-in token endpoint) ---------- */
import { createHash, randomBytes } from 'node:crypto';
const nonceNew = () => { const n = randomBytes(32).toString('base64url'); return { n, nh: createHash('sha256').update(n).digest('base64url') }; };
async function google(code, auth, ret) {
  const nn = nonceNew();
  const st = await call('POST', '/api/auth/google/start', { nh: nn.nh, ret }, auth || {});
  const u = new URL(st.j.url), state = u.searchParams.get('state');
  const cb = await fetch(BASE + `/api/auth/google/callback?state=${state}&code=${code}`, { redirect: 'manual' });
  const loc = cb.headers.get('location') || '';
  return { u, loc, s: cb.status, nonce: nn.n, gid: loc.split('#acct=')[1], lid: loc.split('#acct-link=')[1] };
}
const grantOf = (g, nonce) => call('POST', '/api/auth/grant', { cid: g.gid, nonce: nonce === undefined ? g.nonce : nonce });
{
  const g = await google('alice');
  ok(g.u.origin === 'https://accounts.google.com' && g.u.searchParams.get('code_challenge_method') === 'S256' && g.u.searchParams.get('client_id') === GCID && g.u.searchParams.get('redirect_uri') === BASE + '/api/auth/google/callback', '1g start: Google URL with PKCE and our callback');
  ok(g.s === 302 && g.loc.startsWith(ORIGIN + '/#acct='), '1g callback sends the browser back with a grant');
  ok((await call('POST', '/api/auth/google/start', {})).j.error === 'nonce', '1g a sign-in start without a nonce hash is refused');
  ok((await call('POST', '/api/auth/grant', { cid: g.gid, nonce: g.nonce }, { Origin: 'https://evil.example' })).s === 403, '1g a grant from another site refused');
  ok((await grantOf(g, nonceNew().n)).j.error === 'nonce', '1g a grant with another tab\'s nonce is refused (login CSRF)');
  const gx = await google('alice');
  ok((await grantOf(gx, null)).j.error === 'nonce', '1g a grant without the nonce is refused');
  ok((await grantOf(g)).s === 400, '1g a refused grant is used up');
  const g1 = await google('alice'), gr = await grantOf(g1);
  ok(gr.s === 200 && gr.j.user.name === 'Gina' && gr.j.token, '1g the grant with its own nonce gives a session; the name comes from Google');
  ok((await grantOf(g1)).s === 400, '1g a grant works once');
  ok((await google('alice', null, '/app/')).loc.startsWith(ORIGIN + '/app/#acct='), '1g back to the page path it started on');
  ok((await google('alice', null, '//evil.example/')).loc.startsWith(ORIGIN + '/#acct='), '1g a path that leaves the site falls back to /');
  const g2 = await google('alice'), gr2 = await grantOf(g2);
  ok(gr2.j.user.id === gr.j.user.id, '1g the same Google account signs in to the same account');
  ok((await google('bad')).loc.endsWith('#acct-err=google'), '1g a refused code returns an error hash');
  ok((await google('aud')).loc.endsWith('#acct-err=google'), '1g a token for another client is refused');
  ok((await google('down')).loc.endsWith('#acct-err=google') && (await google('junk')).loc.endsWith('#acct-err=google'), '1g Google unreachable or answering garbage: back to the page with an error');
  const cancel = await call('POST', '/api/auth/google/start', { nh: nonceNew().nh });
  const cl = await fetch(BASE + `/api/auth/google/callback?state=${new URL(cancel.j.url).searchParams.get('state')}&error=access_denied`, { redirect: 'manual' });
  ok((cl.headers.get('location') || '').endsWith('#acct-err=cancelled'), '1g cancelling on Google returns #acct-err=cancelled');
  // linking: Google "bob" onto Gina's account, then "alice" (already Gina's own) and "bob" again
  const T = { Authorization: 'Bearer ' + gr.j.token };
  const link = (g, tok, nonce) => call('POST', '/api/auth/google/link', { cid: g.lid, nonce: nonce === undefined ? g.nonce : nonce }, tok);
  ok((await call('POST', '/api/auth/google/start', {}, T)).j.error === 'nonce', '1g a link start without a nonce hash is refused');
  const gl = await google('bob', T);
  ok(gl.lid && gl.loc.includes('#acct-link='), '1g the callback only hands out a link grant to finish with the token');
  // link CSRF: someone else's link grant (their token, their nonce) redeemed by this account, or with the wrong nonce
  const eve = await grantOf(await google('eve-own'));
  const evil = await google('bob', { Authorization: 'Bearer ' + eve.j.token });
  ok((await link(evil, T, evil.nonce)).j.error === 'nonce', '1g a link grant made for another account cannot be redeemed here');
  ok((await link(gl, T, nonceNew().n)).j.error === 'nonce', '1g a link grant without its nonce is refused');
  const gl2 = await google('bob', T);
  ok((await link(gl2, {})).s === 401, '1g finishing a link needs the token');
  const gl3 = await google('bob', T);
  ok((await link(gl3, T)).j.ok === true, '1g link Google to the signed-in account (token + nonce)');
  const gb = await google('bob'), gbr = await grantOf(gb);
  ok(gbr.j.user.id === gr.j.user.id, '1g the linked Google signs in to that account');
  const other = await google('carol'), oc = await grantOf(other);
  ok((await google('bob', { Authorization: 'Bearer ' + oc.j.token })).loc.endsWith('#acct-err=google_taken'), '1g a Google account on another account cannot be linked');
  ok((await call('GET', '/api/me', undefined, T)).j.google === true, '1g /api/me says Google is linked');
}

/* A token without a browser: make a session row straight in local D1 */
async function rawToken(user) {
  const tok = 'T' + Math.random().toString(36).slice(2).padEnd(30, 'x') + Date.now();
  const { createHash } = await import('node:crypto');
  const h = createHash('sha256').update(tok).digest('base64url');
  const now = Date.now();
  await run(WR, ['d1', 'execute', 'poker-practice-db', '--local', '--persist-to', persist, '--command',
    `INSERT OR IGNORE INTO users (id, name, created) VALUES ('${user}', 'Raw', ${now}); INSERT INTO sessions (hash, user, created, exp) VALUES ('${h}', '${user}', ${now}, ${now + 86400000});`]);
  return { Authorization: 'Bearer ' + tok };
}
{
  const A = await rawToken('uA'), B = await rawToken('uB');
  const me = await call('GET', '/api/me', undefined, A);
  ok(me.s === 200 && me.j.user.id === 'uA' && me.j.docs === 0, '2 /api/me with a session');
  const h = i => ({ id: 'h' + i, t: 1000 + i, dec: [{ v: 'best' }] });
  let r = await call('POST', '/api/docs', { ops: [1, 2, 3].map(i => ({ id: 'h' + i, data: h(i) })) }, A);
  ok(r.s === 200 && r.j.n === 3, '2 push three hands');
  r = await call('GET', '/api/docs?after=0', undefined, A);
  ok(r.j.docs.length === 3 && r.j.next === 3 && !r.j.more && r.j.docs[0].data.dec, '2 pull them back in order (seq 1..3)');
  ok((await call('GET', '/api/docs?after=0', undefined, B)).j.docs.length === 0, '2 another account sees none of them');
  await call('POST', '/api/docs', { ops: [{ id: 'h2', del: 1 }, { id: 'h1', data: { ...h(1), note: 'x' } }] }, A);
  r = await call('GET', '/api/docs?after=3', undefined, A);
  ok(r.j.docs.length === 2 && r.j.docs.some(d => d.id === 'h2' && d.del) && r.j.docs.some(d => d.id === 'h1' && d.data.note === 'x') && r.j.next === 5, '2 a delete and an edit come as changes after seq 3');
  ok((await call('GET', '/api/me', undefined, A)).j.docs === 2, '2 deleted hands do not count');
  ok((await call('POST', '/api/docs', { ops: [{ id: 'h9', data: { id: 'other' } }] }, A)).s === 400, '2 a doc whose id differs is refused');
  ok((await call('POST', '/api/docs', { ops: [{ id: 'h9', data: { id: 'h9', x: 'y'.repeat(50000) } }] }, A)).j.error === 'doc_too_large', '2 an oversized doc is refused');
  ok((await call('POST', '/api/docs', { ops: [{ id: 'h9', data: { id: 'h9', x: 'é'.repeat(30000) } }] }, A)).j.error === 'doc_too_large', '2 the limit is in UTF-8 bytes (30,000 two-byte characters are too many)');
  ok((await call('POST', '/api/docs', { ops: Array.from({ length: 51 }, (_, i) => ({ id: 'z' + i, del: 1 })) }, A)).s === 400, '2 more than 50 ops refused');
  ok((await call('POST', '/api/docs', { ops: [{ id: 'a b', del: 1 }] }, A)).s === 400, '2 a bad id refused');
  ok((await call('POST', '/api/docs', { ops: [{ id: 'd', del: 1 }, { id: 'd', del: 1 }] }, A)).s === 400, '2 duplicate ids in one batch refused');
  const before = (await call('GET', '/api/docs?after=0', undefined, A)).j.next;
  await call('POST', '/api/docs', { ops: [{ id: 'never1', del: 1 }, { id: 'never2', del: 1 }] }, A);
  ok((await call('GET', '/api/docs?after=0', undefined, A)).j.next === before, '2 deleting what was never synced leaves no tombstone');
  // ledgers
  ok((await call('PUT', '/api/meta/elo', { v: { a: 1 }, ver: 0 }, A)).j.ver === 1, '2 first ledger write gets version 1');
  const c = await call('PUT', '/api/meta/elo', { v: { a: 2 }, ver: 0 }, A);
  ok(c.s === 409 && c.j.cur.ver === 1 && c.j.cur.v.a === 1, '2 a stale write gets 409 with the current copy');
  ok((await call('PUT', '/api/meta/elo', { v: { a: 3 }, ver: 1 }, A)).j.ver === 2, '2 a write on the current version lands');
  ok((await call('GET', '/api/meta', undefined, A)).j.elo.v.a === 3, '2 read it back');
  ok((await call('PUT', '/api/meta/secret', { v: 1, ver: 0 }, A)).s === 404, '2 unknown ledger refused');
  ok((await call('PUT', '/api/meta/elo', { v: 1, ver: -1 }, A)).s === 400, '2 a negative version refused');
  ok((await call('PUT', '/api/meta/elo', { v: { a: 1 }, ver: null }, A)).s === 400 && (await call('PUT', '/api/meta/elo', { v: { a: 1 }, ver: '2' }, A)).s === 400 && (await call('PUT', '/api/meta/elo', { v: 5, ver: 2 }, A)).s === 400, '2 a version must be a whole number and the ledger an object');
  // pages of 500, and the per-account cap (600 here via MAX_DOCS)
  const C = await rawToken('uC');
  for (let i = 0; i < 12; i++) await call('POST', '/api/docs', { ops: Array.from({ length: 50 }, (_, j) => ({ id: `c${i * 50 + j}`, data: { id: `c${i * 50 + j}`, t: j, star: 1 } })) }, C);
  let p1 = await call('GET', '/api/docs?after=0', undefined, C), p2 = await call('GET', '/api/docs?after=' + p1.j.next, undefined, C);
  ok(p1.j.docs.length === 500 && p1.j.more && p2.j.docs.length === 100 && !p2.j.more, '2 a pull comes in pages of 500');
  const full = await call('POST', '/api/docs', { ops: [{ id: 'c999', data: { id: 'c999', star: 1 } }] }, C);
  ok(full.s === 413 && full.j.error === 'account_full', '2 an account full of starred hands refuses a new doc');
  ok((await call('POST', '/api/docs', { ops: [{ id: 'c1', data: { id: 'c1', t: 9, star: 1 } }] }, C)).s === 200, '2 but still takes an edit');
  const mix = await call('POST', '/api/docs', { ops: [{ id: 'c3', data: { id: 'c3', t: 9, star: 1 } }, { id: 'c998', data: { id: 'c998', star: 1 } }] }, C);
  ok(mix.s === 413 && JSON.stringify(mix.j.live) === '["c3"]' && mix.j.room === 0, '2 a refused batch names its edits (live) and the room left');
  const plain = await call('POST', '/api/docs', { ops: [{ id: 'c997', data: { id: 'c997', t: 1 } }] }, C);
  ok(plain.s === 413 && plain.j.error === 'account_full', '2 an account full of starred hands refuses an ordinary new hand too (never drops it)');
  ok((await call('POST', '/api/docs', { ops: [{ id: 'c2', del: 1 }, { id: 'c999', data: { id: 'c999' } }] }, C)).s === 200, '2 and a delete makes room in the same batch');
  const tomb = await call('POST', '/api/docs', { ops: [{ id: 'c2', data: { id: 'c2', t: 0, star: 1 } }] }, C);
  ok(tomb.s === 200 && tomb.j.n === 0 && (await call('GET', '/api/me', undefined, C)).j.docs === 600, '2 a stale save of a deleted doc takes no room and changes nothing');
  // a full account of ordinary hands makes room: the oldest unstarred hands roll off, sessions and starred ones stay
  const G = await rawToken('uG');
  for (let i = 0; i < 12; i++) await call('POST', '/api/docs', { ops: Array.from({ length: 50 }, (_, j) => { const n = i * 50 + j; return { id: 'g' + n, data: n === 0 ? { id: 'g0', t: 1, star: 1 } : n === 1 ? { id: 'g1', typ: 'run', t: 2 } : { id: 'g' + n, t: 10 + n } }; }) }, G);
  const roll = await call('POST', '/api/docs', { ops: [{ id: 'gnew', data: { id: 'gnew', t: 99999 } }] }, G);
  const gl = (await call('GET', '/api/docs?after=0', undefined, G)).j.docs;
  const gAll = gl.concat((await call('GET', '/api/docs?after=' + (await call('GET', '/api/docs?after=0', undefined, G)).j.next, undefined, G)).j.docs);
  ok(roll.s === 200 && (await call('GET', '/api/me', undefined, G)).j.docs === 600 && gAll.some(d => d.id === 'g2' && d.del) && gAll.some(d => d.id === 'g0' && !d.del) && gAll.some(d => d.id === 'g1' && !d.del), '2 a full account rolls off its oldest unstarred hand, keeping starred hands and sessions');
  const older = await call('POST', '/api/docs', { ops: [{ id: 'gold', data: { id: 'gold', t: 5 } }, { id: 'gnew2', data: { id: 'gnew2', t: 99998 } }] }, G);
  ok(older.s === 200 && (await call('GET', '/api/me', undefined, G)).j.docs === 600, '2 a full account takes a batch whose own oldest hand is the one to go');
  const gIds = []; for (let a = 0, more = true; more;) { const pg = (await call('GET', '/api/docs?after=' + a + (a ? '&scan=1' : ''), undefined, G)).j; gIds.push(...pg.docs); a = pg.next; more = pg.more; }
  ok(!gIds.some(d => d.id === 'gold') && gIds.some(d => d.id === 'gnew2' && !d.del) && gIds.some(d => d.id === 'g4' && !d.del), '2 a new hand older than every kept one is skipped, not let in to push a newer one out');
  // past MAX_TOMBS (3 here) the oldest go, and a device that missed them starts over
  const D = await rawToken('uD');
  await call('POST', '/api/docs', { ops: ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(id => ({ id, data: { id } })) }, D);
  const seen = (await call('GET', '/api/docs?after=0', undefined, D)).j.next;
  for (const id of ['d1', 'd2', 'd3', 'd4']) await call('POST', '/api/docs', { ops: [{ id, del: 1 }] }, D);
  const fresh = (await call('GET', '/api/docs?after=0', undefined, D)).j;
  ok(fresh.docs.filter(d => !d.del).length === 2 && fresh.docs.filter(d => d.del).length === 3, '2 only the newest 3 tombstones are kept');
  const old = await call('GET', '/api/docs?after=' + seen, undefined, D);
  ok(old.s === 410 && old.j.error === 'resync', '2 tombstones past the cap are pruned; a device behind them is told to resync');
  // the cap holds for pushes at the same time: whatever their order, the account ends at 600
  await call('POST', '/api/docs', { ops: [{ id: 'c5', del: 1 }, { id: 'c6', del: 1 }] }, C);
  const race = await Promise.all([0, 1].map(k => call('POST', '/api/docs', { ops: [{ id: 'r' + k + 'a', data: { id: 'r' + k + 'a', star: 1 } }, { id: 'r' + k + 'b', data: { id: 'r' + k + 'b', star: 1 } }] }, C)));
  ok((await call('GET', '/api/me', undefined, C)).j.docs === 600 && race.filter(r => r.s === 200).length === 1 && race.some(r => r.s === 413 || r.s === 503), '2 two pushes into the last room: one lands, the account stays at its cap');
  ok((await call('GET', '/api/docs?after=Infinity', undefined, C)).j.next >= 0, '2 a nonsense cursor reads as 0');
  // a full pull from 0 over several pages, with tombstones pruned past its first page, finishes (no resync loop)
  for (const id of ['c10', 'c11', 'c12']) await call('POST', '/api/docs', { ops: [{ id, del: 1 }] }, C);
  const s1 = (await call('GET', '/api/docs?after=0', undefined, C)).j;
  const s2 = await call('GET', `/api/docs?after=${s1.next}&scan=1`, undefined, C), s3 = await call('GET', `/api/docs?after=${s1.next}`, undefined, C);
  ok(s1.more && s2.s === 200 && s2.j.docs.length > 0 && s3.s === 410, '2 later pages of a scan from 0 skip the pruned check; a stale cursor still gets 410');
  // a write that races the account's deletion leaves nothing behind
  const E = await rawToken('uE');
  await run(WR, ['d1', 'execute', 'poker-practice-db', '--local', '--persist-to', persist, '--command', "DELETE FROM users WHERE id = 'uE'"]);
  ok((await call('POST', '/api/docs', { ops: [{ id: 'e1', data: { id: 'e1' } }] }, E)).s === 401 && (await call('PUT', '/api/meta/elo', { v: { a: 1 }, ver: 0 }, E)).s === 401, '2 pushes and ledger writes for a deleted account are refused (session check)');
  // the checks inside the batches themselves (what holds when the deletion lands between the session check and the write)
  const g1 = await run(WR, ['d1', 'execute', 'poker-practice-db', '--local', '--persist-to', persist, '--command', "INSERT INTO guard (cap, usr) SELECT 1, NULL WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = 'uE')"]).then(() => '', e => e.message);
  const g2 = await run(WR, ['d1', 'execute', 'poker-practice-db', '--local', '--persist-to', persist, '--command', "INSERT INTO guard (cap, usr) SELECT NULL, 1 WHERE (SELECT COUNT(*) FROM docs WHERE user = 'uC' AND del = 0) > 596"]).then(() => '', e => e.message);
  const g3 = await run(WR, ['d1', 'execute', 'poker-practice-db', '--local', '--persist-to', persist, '--command', "INSERT INTO guard (cap, usr) SELECT NULL, 1 WHERE (SELECT COUNT(*) FROM docs WHERE user = 'uC' AND del = 0) > 597"]).then(() => '', e => e.message);
  ok(/guard\.usr/.test(g1) && /guard\.cap/.test(g2) && !g3, '2 the in-batch checks fail a batch for a missing account or a broken cap, and pass otherwise');
  // an older save sent late (offline) never replaces a newer copy; a delete always lands
  const F = await rawToken('uF');
  await call('POST', '/api/docs', { ops: [{ id: 's1', data: { id: 's1', t: 10, ed: 20, note: 'new' } }, { id: 'r1', data: { id: 'r1', typ: 'run', t: 5, hands: 30, status: 'live' } }] }, F);
  await call('POST', '/api/docs', { ops: [{ id: 's1', data: { id: 's1', t: 10, ed: 15, note: 'old' } }, { id: 'r1', data: { id: 'r1', typ: 'run', t: 5, hands: 12, status: 'live' } }] }, F);
  let sf = (await call('GET', '/api/docs?after=0', undefined, F)).j.docs;
  ok(sf.find(d => d.id === 's1').data.note === 'new' && sf.find(d => d.id === 'r1').data.hands === 30, '2 a stale hand or a run with fewer hands does not overwrite the newer copy');
  await call('POST', '/api/docs', { ops: [{ id: 'r1', data: { id: 'r1', typ: 'run', t: 5, hands: 30, status: 'done' } }, { id: 's1', del: 1 }] }, F);
  sf = (await call('GET', '/api/docs?after=0', undefined, F)).j.docs;
  ok(sf.find(d => d.id === 'r1').data.status === 'done' && sf.find(d => d.id === 's1').del, '2 a finished run and a delete do');
  await call('POST', '/api/docs', { ops: [{ id: 's1', data: { id: 's1', t: 10, ed: 15, note: 'old' } }] }, F);
  ok((await call('GET', '/api/docs?after=0', undefined, F)).j.docs.find(d => d.id === 's1').del, '2 a stale save sent late does not bring a deleted doc back');
  await call('POST', '/api/docs', { ops: [{ id: 's1', data: { id: 's1', t: 10, ed: 20, note: 'new' } }] }, F);
  ok((await call('GET', '/api/docs?after=0', undefined, F)).j.docs.find(d => d.id === 's1').del, '2 nor does a retried save of the very copy that was deleted');
  await call('POST', '/api/docs', { ops: [{ id: 's1', data: { id: 's1', t: 10, ed: 30, note: 'again' } }] }, F);
  ok((await call('GET', '/api/docs?after=0', undefined, F)).j.docs.find(d => d.id === 's1').data.note === 'again', '2 a newer copy does');
  // runs in the app's order: more hands played wins over finished earlier (docAhead)
  await call('POST', '/api/docs', { ops: [{ id: 'r2', data: { id: 'r2', typ: 'run', t: 5, hands: 10, status: 'done' } }] }, F);
  await call('POST', '/api/docs', { ops: [{ id: 'r2', data: { id: 'r2', typ: 'run', t: 5, hands: 15, status: 'live' } }] }, F);
  ok((await call('GET', '/api/docs?after=0', undefined, F)).j.docs.find(d => d.id === 'r2').data.hands === 15, '2 a run played further wins, as on the devices');
  const orphan = await run(WR, ['d1', 'execute', 'poker-practice-db', '--local', '--persist-to', persist, '--json', '--command', "SELECT (SELECT COUNT(*) FROM docs WHERE user = 'uE') + (SELECT COUNT(*) FROM meta WHERE user = 'uE') + (SELECT COUNT(*) FROM counters WHERE user = 'uE') AS n"]);
  ok(/"n":\s*0/.test(orphan), '2 and leave no rows');
  ok((await call('POST', '/api/auth/logout', {}, C)).s === 200 && (await call('GET', '/api/me', undefined, C)).s === 401, '2 sign-out ends the token on the server');
  // delete the account
  ok((await call('DELETE', '/api/me', undefined, A)).s === 200, '2 delete the account');
  ok((await call('GET', '/api/me', undefined, A)).s === 401 && (await call('GET', '/api/me', undefined, B)).s === 200, '2 its token dies; the other account is untouched');
}

/* ---------- 3 two devices in a browser ---------- */
if (only !== 'http') {
  let chromium; try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch (e) { console.log('SKIP 3: no Playwright'); }
  if (chromium) {
    const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(WPORT) }, detached: true });
    procs.push(srv);
    await waitUrl(ORIGIN + '/');
    const browser = await chromium.launch();
    const errs = [];
    async function device(cred) {
      const ctx = await browser.newContext(), p = await ctx.newPage();
      await p.addInitScript(b => { localStorage.setItem('pdt-api', b); }, BASE);
      p.on('pageerror', e => errs.push(e.message));
      const cdp = await ctx.newCDPSession(p);
      await cdp.send('WebAuthn.enable');
      const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
      if (cred) await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: cred });
      await p.goto(ORIGIN + '/'); await p.waitForFunction(() => typeof HIST !== 'undefined' && HIST.ready, null, { timeout: 30000 });
      return { p, cdp, authenticatorId, ctx };
    }
    const openAcct = async p => { await p.click('#bSettings'); await p.waitForSelector('#acctBody button', { timeout: 10000 }); };
    const A = await device();
    await openAcct(A.p);
    ok(await A.p.isVisible('#sAcct') && await A.p.isVisible('#aUp'), '3 Settings shows the Account section signed out');
    // a hand and a Daily Cup answer made before signing up go up with the account
    await A.p.evaluate(() => { const r = { id: 'pre1', t: Date.now() - 5000, mode: 'random', dec: [{ st: 0, v: 'best', loss: 0, ch: 'Fold', best: 'Fold', ctx: {} }], net: 0, n: 6 }; const b = BK.hand(r); saveHand(b || r); });
    await A.p.fill('#aName', 'Tester');
    await A.p.click('#aUp');
    await A.p.waitForFunction(() => CLD.signedIn, null, { timeout: 15000 });
    ok(await A.p.evaluate(() => CLD.user.name) === 'Tester', '3 sign-up with a passkey');
    await A.p.waitForFunction(() => CLD.status().pending === 0 && !CLD.status().busy, null, { timeout: 20000 });
    const nA = await A.p.evaluate(() => HIST.list.length);
    ok(nA >= 1, `3 the device's history went up (${nA} hands)`);
    // a ledger change
    await A.p.evaluate(() => { DLY.L.days['2026-12-16'] = { t: 1, on: 0, done: 0, p: [[0, 0, 'Fold', 'Fold']].concat(Array(14).fill(null)) }; dlySave(); });
    await A.p.waitForTimeout(5500);
    // device B: same passkey (synced passkeys), fresh storage
    const { credentials } = await A.cdp.send('WebAuthn.getCredentials', { authenticatorId: A.authenticatorId });
    ok(credentials.length === 1 && credentials[0].isResidentCredential, '3 the passkey is discoverable');
    const B = await device(credentials[0]);
    ok(await B.p.evaluate(() => HIST.list.length) === 0, '3 device B starts empty');
    await openAcct(B.p);
    await B.p.click('#aIn');
    await B.p.waitForFunction(() => CLD.signedIn, null, { timeout: 15000 });
    await B.p.waitForFunction(() => HIST.list.some(x => x.id === 'pre1'), null, { timeout: 15000 }).catch(() => {});
    ok(await B.p.evaluate(() => HIST.list.some(x => x.id === 'pre1')), '3 device B signs in with the passkey and gets the hand');
    await B.p.waitForFunction(() => DLY.L.days['2026-12-16'], null, { timeout: 15000 }).catch(() => {});
    ok(await B.p.evaluate(() => !!DLY.L.days['2026-12-16']), '3 device B gets the Daily Cup ledger');
    await B.p.reload(); await B.p.waitForFunction(() => HIST.ready, null, { timeout: 30000 });
    ok(await B.p.evaluate(() => HIST.list.some(x => x.id === 'pre1') && PDS.mode === 'idb'), '3 a pulled hand is still there after B reloads (IndexedDB)');
    // ledgers from both devices add up
    await B.p.evaluate(() => { DLY.L.days['2026-12-17'] = { t: 2, on: 0, done: 0, p: [[1, 0.3, 'Call', 'Fold']].concat(Array(14).fill(null)) }; dlySave(); });
    await B.p.waitForTimeout(5500);
    await A.p.evaluate(() => { DLY.L.days['2026-12-18'] = { t: 3, on: 0, done: 0, p: [[0, 0, 'Fold', 'Fold']].concat(Array(14).fill(null)) }; dlySave(); });
    await A.p.waitForTimeout(5500);
    await B.p.evaluate(() => cloudSync()); await B.p.waitForTimeout(800);
    ok(await B.p.evaluate(() => ['2026-12-16', '2026-12-17', '2026-12-18'].every(k => DLY.L.days[k])) && await A.p.evaluate(() => ['2026-12-16', '2026-12-17', '2026-12-18'].every(k => DLY.L.days[k])), '3 Daily Cup days played on two devices end up on both');
    // B deletes the hand; after the undo window A's next sync drops it
    await B.p.evaluate(() => { const id = 'pre1'; HIST.list = HIST.list.filter(x => x.id !== id); storeHands(); dbDel(id); });
    await B.p.waitForFunction(() => !PDEL.size && CLD.status().pending === 0 && !CLD.status().busy, null, { timeout: 30000 });
    await A.p.evaluate(() => cloudSync());
    await A.p.waitForFunction(() => !HIST.list.some(x => x.id === 'pre1'), null, { timeout: 10000 }).catch(() => {});
    ok(await A.p.evaluate(() => !HIST.list.some(x => x.id === 'pre1')), '3 a delete on B reaches A');
    await A.p.reload(); await A.p.waitForFunction(() => HIST.ready, null, { timeout: 30000 }); await A.p.waitForTimeout(500);
    ok(await A.p.evaluate(() => !HIST.list.some(x => x.id === 'pre1')), '3 and stays deleted after A reloads');
    // a third device with an older copy of an edited hand and a copy of the deleted one signs in
    await A.p.evaluate(() => { const r = BK.hand({ id: 'pre2', t: Date.now() - 9000, ed: Date.now(), note: 'new', mode: 'random', dec: [{ st: 0, v: 'best', loss: 0, ch: 'Fold', best: 'Fold', ctx: {} }], net: 0, n: 6 }); saveHand(r); });
    await A.p.waitForFunction(() => CLD.status().pending === 0 && !CLD.status().busy, null, { timeout: 15000 });
    // the passkey as B last used it: a copy with an older signature counter is refused as a possible clone
    const Cd = await device((await B.cdp.send('WebAuthn.getCredentials', { authenticatorId: B.authenticatorId })).credentials[0]);
    await Cd.p.evaluate(() => { for (const [id, note] of [['pre2', 'old'], ['pre1', 'zombie']]) saveHand(BK.hand({ id, t: Date.now() - 9000, ed: Date.now() - 8000, note, mode: 'random', dec: [{ st: 0, v: 'best', loss: 0, ch: 'Fold', best: 'Fold', ctx: {} }], net: 0, n: 6 })); });
    await openAcct(Cd.p); await Cd.p.click('#aIn');
    await Cd.p.waitForFunction(() => CLD.signedIn && !CLM.busy && CLD.status().pending === 0 && !CLD.status().busy, null, { timeout: 20000 });
    ok(await Cd.p.evaluate(() => { const h = HIST.list.find(x => x.id === 'pre2'); return h && h.note === 'new' && !HIST.list.some(x => x.id === 'pre1'); }), '3 signing in pulls first: the newer edit wins and the deleted hand goes');
    await A.p.evaluate(() => cloudSync()); await A.p.waitForTimeout(800);
    ok(await A.p.evaluate(() => { const h = HIST.list.find(x => x.id === 'pre2'); return h && h.note === 'new' && !HIST.list.some(x => x.id === 'pre1'); }), '3 and the stale copies never reach the account');
    // offline: changes wait in the outbox and go when the server is back
    await A.ctx.setOffline(true);
    await A.p.evaluate(() => { const r = BK.hand({ id: 'off1', t: Date.now(), mode: 'random', dec: [{ st: 0, v: 'best', loss: 0, ch: 'Fold', best: 'Fold', ctx: {} }], net: 0, n: 6 }); saveHand(r); });
    await A.p.waitForTimeout(2500);
    const off = await A.p.evaluate(() => CLD.status());
    ok(off.pending === 1 && off.error === 'network', '3 offline: the change waits in the outbox');
    await A.ctx.setOffline(false);
    await A.p.route(BASE + '/**', r => r.abort()); // the server stays unreachable across a reload
    await A.p.reload(); await A.p.waitForFunction(() => HIST.ready, null, { timeout: 30000 }); await A.p.waitForTimeout(800);
    ok(await A.p.evaluate(() => CLD.status().pending === 1 && HIST.list.some(x => x.id === 'off1')), '3 the waiting change survives a reload');
    await A.p.unroute(BASE + '/**');
    await A.p.waitForFunction(() => CLD.status().pending === 0, null, { timeout: 40000 }).catch(() => {});
    ok(await A.p.evaluate(() => CLD.status().pending) === 0, '3 back online: sent on its own (retry with backoff)');
    await B.p.evaluate(() => cloudSync());
    await B.p.waitForFunction(() => HIST.list.some(x => x.id === 'off1'), null, { timeout: 10000 }).catch(() => {});
    ok(await B.p.evaluate(() => HIST.list.some(x => x.id === 'off1')), '3 and reaches B');
    // a delete made offline survives the next sync (the account still has the hand and answers with it)
    await A.ctx.setOffline(true);
    await A.p.evaluate(() => { const id = 'off1'; HIST.list = HIST.list.filter(x => x.id !== id); storeHands(); dbDel(id); });
    await A.p.waitForFunction(() => !PDEL.size && CLD.status().pending === 1, null, { timeout: 30000 }).catch(() => {});
    await A.ctx.setOffline(false);
    await A.p.evaluate(() => cloudSync());
    await A.p.waitForFunction(() => CLD.status().pending === 0 && !CLD.status().busy && !CLM.busy, null, { timeout: 15000 }).catch(() => {});
    ok(await A.p.evaluate(() => !HIST.list.some(x => x.id === 'off1')), '3 a hand deleted offline does not come back when the sync pulls');
    await B.p.evaluate(() => cloudSync());
    await B.p.waitForFunction(() => !HIST.list.some(x => x.id === 'off1'), null, { timeout: 10000 }).catch(() => {});
    ok(await B.p.evaluate(() => !HIST.list.some(x => x.id === 'off1')), '3 and the delete reaches B');
    await A.p.reload(); await A.p.waitForFunction(() => HIST.ready, null, { timeout: 30000 });
    ok(await A.p.evaluate(() => CLD.signedIn && CLD.user.name === 'Tester'), '3 still signed in after a reload');
    await openAcct(A.p);
    ok(/Signed in as/.test(await A.p.textContent('#acctBody')), '3 Settings shows the account');
    // a cleared note on A clears on B too
    await A.p.evaluate(() => { const h = HIST.list.find(x => x.id === 'pre2'); delete h.note; h.ed = Date.now(); persistHand(h); });
    await A.p.waitForFunction(() => CLD.status().pending === 0 && !CLD.status().busy, null, { timeout: 15000 });
    await B.p.evaluate(() => cloudSync()); await B.p.waitForTimeout(800);
    ok(await B.p.evaluate(() => { const h = HIST.list.find(x => x.id === 'pre2'); return h && !h.note; }), '3 a note cleared on one device is cleared on the other');
    // a second passkey from Settings (an authenticator that does not hold this account's first one, as on a new device)
    for (const c of (await A.cdp.send('WebAuthn.getCredentials', { authenticatorId: A.authenticatorId })).credentials) await A.cdp.send('WebAuthn.removeCredential', { authenticatorId: A.authenticatorId, credentialId: c.credentialId });
    await A.p.click('#aAdd');
    for (let i = 0; i < 20 && await A.p.evaluate(async () => (await CLD.me()).passkeys) !== 2; i++) await sleep(500);
    ok(await A.p.evaluate(async () => (await CLD.me()).passkeys) === 2, '3 Add a passkey: the account has two');
    // link Google from the page (token + this tab's nonce), then that Google signs in to this account
    const lurl = new URL(await A.p.evaluate(() => CLD.googleUrl(true)));
    const lcb = await fetch(BASE + `/api/auth/google/callback?state=${lurl.searchParams.get('state')}&code=tester-g`, { redirect: 'manual' });
    await A.p.goto(lcb.headers.get('location').replace('/#', '/?l=1#'));
    for (let i = 0; i < 20 && !await A.p.evaluate(async () => CLD.signedIn && (await CLD.me()).google); i++) await sleep(500);
    ok(await A.p.evaluate(async () => CLD.signedIn && CLD.user.name === 'Tester' && (await CLD.me()).google && !/acct/.test(location.hash)), '3 Link Google: linked to the signed-in account, hash cleared');
    // sign-out right after a delete (inside its undo window) and a ledger change (inside its debounce): both still land
    await A.p.evaluate(() => { const id = 'pre2'; const h = HIST.list.find(x => x.id === id); HIST.list = HIST.list.filter(x => x.id !== id); storeHands(); dbDel(id); DLY.L.days['2026-12-19'] = { t: 4, on: 0, done: 0, p: [[2, 0, 'Call', 'Call']].concat(Array(14).fill(null)) }; dlySave(); window.__keep = h; });
    const tokA = await A.p.evaluate(() => JSON.parse(localStorage.getItem('pdt-acct')).token);
    await openAcct(A.p);
    await A.p.click('#aOut');
    await A.p.waitForFunction(() => !CLD.signedIn, null, { timeout: 10000 });
    ok(await A.p.evaluate(() => !localStorage.getItem('pdt-acct')), '3 sign out drops the token');
    const after = await B.p.evaluate(async () => { await cloudSync(); return { gone: !HIST.list.some(x => x.id === 'pre2'), day: !!DLY.L.days['2026-12-19'] }; });
    ok(after.gone && after.day, '3 a delete and a Daily Cup made seconds before signing out still reached the account');
    ok((await call('GET', '/api/me', undefined, { Authorization: 'Bearer ' + tokA })).s === 401, '3 and the token is dead on the server');
    // what the first account leaves on this device: a hand, a finished session and an Elo history
    await A.p.evaluate(async () => {
      const h = { id: 'iso1', t: Date.now(), dec: [{ v: 'best' }] }, r = { id: 'isoR', typ: 'run', t: Date.now(), hands: 3, status: 'done', cfg: {} };
      HIST.list.unshift(h); RUNS.list.unshift(r); storeHands(); storeRuns(); PDS.put(h); PDS.put(r);
      ELO.L.base.n = 7; store('pdt-elo', ELO.L); await PDS.settle();
    });
    // Google, started from the page (its nonce in sessionStorage), back with a grant: signed in as the Google account
    const gurl = new URL(await A.p.evaluate(() => CLD.googleUrl(false)));
    const gcb = await fetch(BASE + `/api/auth/google/callback?state=${gurl.searchParams.get('state')}&code=dave`, { redirect: 'manual' });
    await A.p.goto(gcb.headers.get('location'));
    await A.p.waitForFunction(() => CLD.signedIn, null, { timeout: 10000 }).catch(() => {});
    ok(await A.p.evaluate(() => CLD.signedIn && CLD.user.name === 'Gina' && !/acct/.test(location.hash)), '3 back from Google: signed in, hash cleared');
    await A.p.waitForFunction(() => !CLM.busy && CLD.status().pending === 0 && !CLD.status().busy, null, { timeout: 15000 }).catch(() => {});
    ok(await A.p.evaluate(() => !HIST.list.some(x => x.id === 'iso1') && !RUNS.list.some(x => x.id === 'isoR') && ELO.L.base.n === 0 && !DLY.L.days['2026-12-16']), '3 another account on this device: the first account\'s hands, sessions, Elo and Daily Cups are set aside here');
    const gme = await A.p.evaluate(async () => { const r = await CLD.metaAll(); return { me: await CLD.me(), daily: r.daily && r.daily.v, elo: r.elo && r.elo.v }; });
    ok(gme.me.docs === 0 && !(gme.daily && gme.daily.days && gme.daily.days['2026-12-16']) && !(gme.elo && gme.elo.base && gme.elo.base.n === 7), '3 and nothing of the first account reached the second one');
    await A.p.reload(); await A.p.waitForFunction(() => HIST.ready, null, { timeout: 30000 }); await A.p.waitForTimeout(800);
    ok(await A.p.evaluate(() => !HIST.list.some(x => x.id === 'iso1') && !RUNS.list.some(x => x.id === 'isoR') && PDS.mode === 'idb'), '3 and it stays set aside after a reload (cleared from IndexedDB too)');
    ok((await A.p.evaluate(async () => (await CLD.me()).docs)) === 0, '3 still nothing uploaded to the second account after the reload');
    await A.p.evaluate(() => CLD.signOut());
    // the tab closed before another account's history was cleared: the next load clears it
    await A.p.evaluate(async () => { PDS.put({ id: 'stray', t: Date.now(), dec: [{ v: 'best' }] }); await PDS.settle(); localStorage.setItem('pdt-wipe', '"u0"'); });
    await A.p.reload(); await A.p.waitForFunction(() => HIST.ready, null, { timeout: 30000 }); await A.p.waitForTimeout(800);
    ok(await A.p.evaluate(() => !HIST.list.some(x => x.id === 'stray') && !localStorage.getItem('pdt-wipe')), '3 a switch the last visit did not finish clearing is cleared on the next load');
    await A.p.reload(); await A.p.waitForFunction(() => HIST.ready, null, { timeout: 30000 });
    ok(await A.p.evaluate(() => !HIST.list.some(x => x.id === 'stray')), '3 and stays cleared');
    // a grant link made by someone else signs nobody in (login CSRF)
    const evil = await google('mallory');
    await Cd.p.evaluate(() => CLD.signOut());
    await Cd.p.goto(evil.loc.replace('#', '?x=1#')); await Cd.p.waitForTimeout(1500);
    ok(await Cd.p.evaluate(() => !CLD.signedIn), '3 a grant link from another browser does not sign this one in');
    // Google round trip comes back with an error hash
    await A.p.goto(ORIGIN + '/#acct-err=cancelled'); await A.p.waitForTimeout(1200);
    ok(!/acct/.test(await A.p.evaluate(() => location.hash)), '3 the #acct-err hash is cleared');
    // delete the account from Settings: two clicks
    await openAcct(Cd.p); await Cd.p.click('#aIn'); await Cd.p.waitForFunction(() => CLD.signedIn, null, { timeout: 15000 });
    await Cd.p.waitForSelector('#aDel', { timeout: 10000 });
    await Cd.p.click('#aDel');
    ok(/Click again/.test(await Cd.p.textContent('#aDel')) && await Cd.p.evaluate(() => CLD.signedIn), '3 the first click on Delete account only asks again');
    const nCd = await Cd.p.evaluate(() => HIST.list.length);
    await Cd.p.click('#aDel'); await Cd.p.waitForFunction(() => !CLD.signedIn, null, { timeout: 10000 });
    ok(await Cd.p.evaluate(n => HIST.list.length === n && !localStorage.getItem('pdt-owner'), nCd), '3 after deleting the account its hands stay on the device, which is free for the next account');
    await openAcct(B.p); await B.p.evaluate(() => CLD.me().catch(e => e.status));
    ok(await B.p.evaluate(() => !CLD.signedIn), '3 the second deletes it: other devices are signed out');
    await openAcct(B.p); await B.p.click('#aIn'); await B.p.waitForTimeout(2500);
    ok(await B.p.evaluate(() => !CLD.signedIn), '3 the deleted account\'s passkey no longer signs in');
    ok(!errs.length, '3 no page errors' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));
    await browser.close();
  }
}
console.log(`${pass} passed, ${failN} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
kill();
process.exit(failN ? 1 : 0);
