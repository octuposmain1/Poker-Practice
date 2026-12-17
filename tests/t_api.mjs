/* The account and sync API (api/, ADR-015) on a local Worker (wrangler dev, local D1), plus a two-device browser run:
   passkey sign-up on one device, sign-in on another, hands/ledgers/deletes syncing both ways.
   Needs `npm install` in api/ and Playwright; skips (exit 0) without them.
   node tests/t_api.mjs            everything
   node tests/t_api.mjs http       the HTTP checks only */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), API = path.join(ROOT, 'api');
const WR = path.join(API, 'node_modules', '.bin', 'wrangler');
if (!fs.existsSync(WR)) { console.log('SKIP: run npm install in api/ first'); process.exit(0); }
const only = process.argv[2];
const APORT = 8788, WPORT = 8093, ORIGIN = `http://localhost:${WPORT}`, BASE = `http://localhost:${APORT}`;
let pass = 0, failN = 0;
const ok = (c, m) => { if (c) { pass++; console.log('PASS ' + m); } else { failN++; console.log('FAIL ' + m); } };
const t0 = Date.now(), procs = [];
const kill = () => { for (const p of procs) try { process.kill(-p.pid, 'SIGTERM'); } catch (e) { /* gone */ } };
process.on('exit', kill);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_PROXY: [process.env.NO_PROXY, '127.0.0.1,localhost'].filter(Boolean).join(','), no_proxy: [process.env.no_proxy, '127.0.0.1,localhost'].filter(Boolean).join(',') };
function run(cmd, args, opts) { return new Promise((res, rej) => { const p = spawn(cmd, args, { cwd: API, env, ...opts }); let o = ''; p.stdout.on('data', d => o += d); p.stderr.on('data', d => o += d); p.on('exit', c => c ? rej(new Error(o)) : res(o)); }); }
async function waitUrl(u, ms = 60000) { const end = Date.now() + ms; while (Date.now() < end) { try { const r = await fetch(u); if (r.ok) return true; } catch (e) { /* not yet */ } await sleep(300); } return false; }

const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'ptapi-'));
await run(WR, ['d1', 'migrations', 'apply', 'poker-practice-db', '--local', '--persist-to', persist]);
/* A stand-in for Google's token endpoint: answers any code with an ID token for subject "g-<code>" */
import http from 'node:http';
const GPORT = 8794, GCID = 'test-client.apps.googleusercontent.com';
const jwt = b => ['{"alg":"none"}', JSON.stringify(b), 'sig'].map(x => Buffer.from(x).toString('base64url')).join('.');
const gsrv = http.createServer((q, r) => { let d = ''; q.on('data', c => d += c); q.on('end', () => {
  const f = new URLSearchParams(d), code = f.get('code') || '';
  const ok2 = f.get('client_secret') === 'sec' && f.get('code_verifier') && f.get('grant_type') === 'authorization_code';
  const body = code === 'bad' || !ok2 ? { error: 'invalid_grant' } : { id_token: jwt({ iss: 'https://accounts.google.com', aud: code === 'aud' ? 'other' : GCID, sub: 'g-' + code, given_name: 'Gina', exp: Date.now() / 1000 + 600 }) };
  r.writeHead(body.error ? 400 : 200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(body)); }); }).listen(GPORT);
process.on('exit', () => gsrv.close());
const wd = spawn(WR, ['dev', '--port', String(APORT), '--ip', '127.0.0.1', '--persist-to', persist, '--var', `ORIGINS:${ORIGIN}`, '--var', `GOOGLE_CLIENT_ID:${GCID}`, '--var', 'GOOGLE_CLIENT_SECRET:sec', '--var', `GOOGLE_TOKEN_URL:http://127.0.0.1:${GPORT}/token`, '--show-interactive-dev-session=false'], { cwd: API, env, detached: true });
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
  ok((await call('POST', '/api/auth/grant', { cid: 'nope' })).j.error === 'challenge', '1 an unknown grant is refused');
  const cb = await fetch(BASE + '/api/auth/google/callback?state=nope&code=x', { redirect: 'manual' });
  ok(cb.status === 400, '1 Google callback with an unknown state is refused');
  ok((await call('GET', '/api/nope', undefined)).s === 401 && (await call('POST', '/api/auth/nope', {})).s === 401, '1 unknown routes behind the token');
}

/* ---------- Google round trip (the stand-in token endpoint) ---------- */
async function google(code, auth) {
  const st = await call('POST', '/api/auth/google/start', {}, auth || {});
  const u = new URL(st.j.url), state = u.searchParams.get('state');
  const cb = await fetch(BASE + `/api/auth/google/callback?state=${state}&code=${code}`, { redirect: 'manual' });
  return { u, loc: cb.headers.get('location') || '', s: cb.status };
}
{
  const g = await google('alice');
  ok(g.u.origin === 'https://accounts.google.com' && g.u.searchParams.get('code_challenge_method') === 'S256' && g.u.searchParams.get('client_id') === GCID && g.u.searchParams.get('redirect_uri') === BASE + '/api/auth/google/callback', '1g start: Google URL with PKCE and our callback');
  ok(g.s === 302 && g.loc.startsWith(ORIGIN + '/#acct='), '1g callback sends the browser back with a grant');
  const gid = g.loc.split('=')[1];
  ok((await call('POST', '/api/auth/grant', { cid: gid }, { Origin: 'https://evil.example' })).s === 403, '1g a grant from another site refused');
  const gr = await call('POST', '/api/auth/grant', { cid: gid });
  ok(gr.s === 200 && gr.j.user.name === 'Gina' && gr.j.token, '1g the grant gives a session; the name comes from Google');
  ok((await call('POST', '/api/auth/grant', { cid: gid })).s === 400, '1g a grant works once');
  const g2 = await google('alice'), gr2 = await call('POST', '/api/auth/grant', { cid: g2.loc.split('=')[1] });
  ok(gr2.j.user.id === gr.j.user.id, '1g the same Google account signs in to the same account');
  ok((await google('bad')).loc.endsWith('#acct-err=google'), '1g a refused code returns an error hash');
  ok((await google('aud')).loc.endsWith('#acct-err=google'), '1g a token for another client is refused');
  const cancel = await call('POST', '/api/auth/google/start', {});
  const cl = await fetch(BASE + `/api/auth/google/callback?state=${new URL(cancel.j.url).searchParams.get('state')}&error=access_denied`, { redirect: 'manual' });
  ok((cl.headers.get('location') || '').endsWith('#acct-err=cancelled'), '1g cancelling on Google returns #acct-err=cancelled');
  // linking: Google "bob" onto Gina's account, then "alice" (already Gina's own) and "bob" again
  const T = { Authorization: 'Bearer ' + gr.j.token };
  ok((await google('bob', T)).loc.endsWith('#acct-linked=google'), '1g link Google to the signed-in account');
  const gb = await google('bob'), gbr = await call('POST', '/api/auth/grant', { cid: gb.loc.split('=')[1] });
  ok(gbr.j.user.id === gr.j.user.id, '1g the linked Google signs in to that account');
  const other = await google('carol'), oc = await call('POST', '/api/auth/grant', { cid: other.loc.split('=')[1] });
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
  ok((await call('POST', '/api/docs', { ops: Array.from({ length: 51 }, (_, i) => ({ id: 'z' + i, del: 1 })) }, A)).s === 400, '2 more than 50 ops refused');
  ok((await call('POST', '/api/docs', { ops: [{ id: 'a b', del: 1 }] }, A)).s === 400, '2 a bad id refused');
  ok((await call('POST', '/api/docs', { ops: [{ id: 'd', del: 1 }, { id: 'd', del: 1 }] }, A)).s === 400, '2 duplicate ids in one batch refused');
  // ledgers
  ok((await call('PUT', '/api/meta/elo', { v: { a: 1 }, ver: 0 }, A)).j.ver === 1, '2 first ledger write gets version 1');
  const c = await call('PUT', '/api/meta/elo', { v: { a: 2 }, ver: 0 }, A);
  ok(c.s === 409 && c.j.cur.ver === 1 && c.j.cur.v.a === 1, '2 a stale write gets 409 with the current copy');
  ok((await call('PUT', '/api/meta/elo', { v: { a: 3 }, ver: 1 }, A)).j.ver === 2, '2 a write on the current version lands');
  ok((await call('GET', '/api/meta', undefined, A)).j.elo.v.a === 3, '2 read it back');
  ok((await call('PUT', '/api/meta/secret', { v: 1, ver: 0 }, A)).s === 404, '2 unknown ledger refused');
  ok((await call('PUT', '/api/meta/elo', { v: 1, ver: -1 }, A)).s === 400, '2 a negative version refused');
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
    // B deletes the hand; after the undo window A's next sync drops it
    await B.p.evaluate(() => { const id = 'pre1'; HIST.list = HIST.list.filter(x => x.id !== id); storeHands(); dbDel(id); });
    await B.p.waitForFunction(() => !PDEL.size && CLD.status().pending === 0 && !CLD.status().busy, null, { timeout: 30000 });
    await A.p.evaluate(() => cloudSync());
    await A.p.waitForFunction(() => !HIST.list.some(x => x.id === 'pre1'), null, { timeout: 10000 }).catch(() => {});
    ok(await A.p.evaluate(() => !HIST.list.some(x => x.id === 'pre1')), '3 a delete on B reaches A');
    // offline: changes wait in the outbox and go when the server is back
    await A.ctx.setOffline(true);
    await A.p.evaluate(() => { const r = BK.hand({ id: 'off1', t: Date.now(), mode: 'random', dec: [{ st: 0, v: 'best', loss: 0, ch: 'Fold', best: 'Fold', ctx: {} }], net: 0, n: 6 }); saveHand(r); });
    await A.p.waitForTimeout(2500);
    const off = await A.p.evaluate(() => CLD.status());
    ok(off.pending === 1 && off.error === 'network', '3 offline: the change waits in the outbox');
    await A.ctx.setOffline(false);
    await A.p.evaluate(() => CLD.flush());
    await A.p.waitForFunction(() => CLD.status().pending === 0, null, { timeout: 15000 }).catch(() => {});
    ok(await A.p.evaluate(() => CLD.status().pending) === 0, '3 back online: sent');
    await B.p.evaluate(() => cloudSync());
    await B.p.waitForFunction(() => HIST.list.some(x => x.id === 'off1'), null, { timeout: 10000 }).catch(() => {});
    ok(await B.p.evaluate(() => HIST.list.some(x => x.id === 'off1')), '3 and reaches B');
    // the outbox survives a reload
    await A.p.reload(); await A.p.waitForFunction(() => HIST.ready, null, { timeout: 30000 });
    ok(await A.p.evaluate(() => CLD.signedIn && CLD.user.name === 'Tester'), '3 still signed in after a reload');
    await openAcct(A.p);
    ok(/Signed in as/.test(await A.p.textContent('#acctBody')), '3 Settings shows the account');
    await A.p.click('#aOut');
    await A.p.waitForFunction(() => !CLD.signedIn, null, { timeout: 10000 });
    ok(await A.p.evaluate(() => HIST.list.some(x => x.id === 'off1') && !localStorage.getItem('pdt-acct')), '3 sign out keeps the device history and drops the token');
    // back from Google with a grant: signed in as the Google account
    const gd = await google('dave');
    await A.p.goto(ORIGIN + '/?g=1' + gd.loc.slice(gd.loc.indexOf('#')));
    await A.p.waitForFunction(() => CLD.signedIn, null, { timeout: 10000 }).catch(() => {});
    ok(await A.p.evaluate(() => CLD.signedIn && CLD.user.name === 'Gina' && !/acct/.test(location.hash)), '3 back from Google: signed in, hash cleared');
    await A.p.evaluate(() => CLD.signOut());
    // Google round trip comes back with an error hash
    await A.p.goto(ORIGIN + '/#acct-err=cancelled'); await A.p.waitForTimeout(1200);
    ok(!/acct/.test(await A.p.evaluate(() => location.hash)), '3 the #acct-err hash is cleared');
    ok(!errs.length, '3 no page errors' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));
    await browser.close();
  }
}
console.log(`${pass} passed, ${failN} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
kill();
process.exit(failN ? 1 : 0);
