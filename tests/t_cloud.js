/* PT.CLOUD (public/js/cloud.js) against a fake server: outbox order, a full account and its recovery, backoff,
   a dead token, account switches, the ledger merge loop, the Google nonce. No network, no browser.
   node tests/t_cloud.js */
'use strict';
const path = require('path');
global.PT = {};
require(path.join(__dirname, '..', 'public', 'js', 'cloud.js'));
const C = global.PT.CLOUD;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('PASS ' + m); } else { fail++; console.log('FAIL ' + m); } };
const t0 = Date.now();

function mem() { const m = new Map(); return { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), m }; }
/* A fake API: docs by id, a cap, a switch to go offline, and a log of what was sent */
function server(cap = 1e9) {
  const S = { docs: new Map(), meta: {}, cap, off: false, log: [], status401: false, seq: 0, feed: [] };
  S.fetch = async (url, o) => {
    if (S.off) throw new TypeError('offline');
    const u = new URL(url), b = o.body ? JSON.parse(o.body) : null, p = u.pathname;
    const res = (st, j) => ({ ok: st < 300, status: st, json: async () => j });
    S.lastAuth = o.headers.Authorization || null;
    if (S.status401 && (S.status401 === true || S.status401 === S.lastAuth)) return res(401, { error: 'auth' });
    if (S.hook) { const h = S.hook; S.hook = null; await h(p, o); }
    if (S.off) throw new TypeError('offline');
    S.log.push(o.method + ' ' + p + (b && b.ops ? ' ' + b.ops.map(x => (x.del ? '-' : '+') + x.id).join(',') : ''));
    if (p === '/api/docs' && o.method === 'POST') {
      const adds = b.ops.filter(x => !x.del && !S.docs.has(x.id)).length, dels = b.ops.filter(x => x.del && S.docs.has(x.id)).length;
      if (S.docs.size + adds - dels > S.cap) return res(413, { error: 'account_full', live: b.ops.filter(x => !x.del && S.docs.has(x.id)).map(x => x.id), room: Math.max(0, S.cap - S.docs.size + dels) });
      if (b.ops.some(x => x.data && x.data.bad)) return res(413, { error: 'doc_too_large' });
      for (const x of b.ops) { if (x.del) S.docs.delete(x.id); else S.docs.set(x.id, x.data); S.feed.push({ seq: ++S.seq, id: x.id, del: x.del ? 1 : 0, data: x.data }); }
      return res(200, { ok: true });
    }
    if (p === '/api/docs' && o.method === 'GET') {
      const after = +u.searchParams.get('after'), rows = S.feed.filter(r => r.seq > after), last = new Map();
      for (const r of rows) last.set(r.id, r);
      if (S.pruned && after && after < S.pruned && u.searchParams.get('scan') !== '1') return res(410, { error: 'resync' });
      const page = [...last.values()].sort((a, b) => a.seq - b.seq).slice(0, 3); // tiny pages: pagination is exercised
      const more = [...last.values()].length > 3;
      return res(200, { docs: page.map(r => r.del ? { id: r.id, del: 1, stamp: r.stamp } : { id: r.id, data: r.data }), next: page.length ? page[page.length - 1].seq : after, more });
    }
    if (p === '/api/meta' && o.method === 'GET') return res(200, S.meta);
    if (p.startsWith('/api/meta/') && o.method === 'PUT') {
      const k = p.split('/').pop(), cur = S.meta[k] || { v: null, ver: 0 };
      if (S.metaRace === 'always') return res(409, { error: 'conflict', cur: { v: { n: ['x' + S.seq++] }, ver: cur.ver + S.seq } });
      if (S.metaRace) { S.metaRace--; S.meta[k] = { v: { n: [...(cur.v ? cur.v.n : []), 'other'] }, ver: cur.ver + 1 }; return res(409, { error: 'conflict', cur: S.meta[k] }); }
      if (S.metaFail === k) return res(500, { error: 'server' });
      if (b.ver !== cur.ver) return res(409, { error: 'conflict', cur });
      S.meta[k] = { v: b.v, ver: cur.ver + 1 }; return res(200, { ok: true, ver: cur.ver + 1 });
    }
    if (p === '/api/auth/logout') return res(200, { ok: true });
    if (p === '/api/auth/google/start') { S.lastStart = b; return res(200, { url: 'https://accounts.google.com/x' }); }
    if (p === '/api/auth/grant') { S.lastGrant = b; return res(200, { token: 'tok2', user: { id: 'u2', name: 'G' } }); }
    if (p === '/api/auth/google/link') { S.lastLink = { b, auth: S.lastAuth }; return res(200, { ok: true }); }
    if (p === '/api/me') { await new Promise(r => setTimeout(r, 20)); return S.slow401 ? res(401, { error: 'auth' }) : res(200, {}); }
    return res(404, { error: 'not_found' });
  };
  return S;
}
/* Timers run only when asked */
function clock() { const q = []; return { set: (f, ms) => { q.push(f); return q.length; }, clear: () => {}, run: async () => { while (q.length) await q.shift()(); } }; }
function dev(S, docs, ls = mem()) {
  const k = clock();
  ls.setItem('pdt-acct', JSON.stringify({ token: 'tok', user: { id: 'u1', name: 'A' }, after: 0, ver: {} }));
  const c = C.make({ fetch: S.fetch, ls, ss: mem(), base: 'https://api.test', setTimeout: k.set, clearTimeout: k.clear, crypto: require('crypto').webcrypto, loc: { pathname: '/app/' } });
  c.S.getDoc = id => docs.get(id) || null;
  return { c, k, ls };
}

(async () => {
  /* 1 outbox: deletes go first; a doc gone from the device is dropped */
  {
    const S = server(), docs = new Map([['a', { id: 'a', t: 1 }], ['b', { id: 'b', t: 2 }]]), { c } = dev(S, docs);
    c.queue('a', 'set'); c.queue('x', 'del'); c.queue('b', 'set'); c.queue('gone', 'set');
    await c.flush();
    ok(S.log[0] === 'POST /api/docs -x', '1 deletes are sent before saves');
    ok(S.docs.has('a') && S.docs.has('b') && c.status().pending === 0, '1 saves follow; a doc no longer on the device is dropped');
  }
  /* 2 a full account: it fills to its cap, then saves stop, deletes still go, and a delete that lands resumes saves */
  {
    const S = server(2), docs = new Map(['a', 'b', 'c'].map(id => [id, { id, t: 1 }])), { c } = dev(S, docs);
    ['a', 'b', 'c'].forEach(id => c.queue(id, 'set'));
    await c.flush();
    let st = c.status();
    ok(st.full && st.pending === 1 && S.docs.size === 2, '2 over the cap: filled to the cap, account full, the rest stays queued');
    const n = S.log.length; await c.flush();
    ok(S.log.length === n + 1 && S.log[n] === 'POST /api/docs +c' && c.status().pending === 1, '2 while full, one try per pass: refused, still queued');
    docs.set('b', { id: 'b', t: 5, note: 'edit' }); c.queue('b', 'set'); await c.flush();
    ok(S.docs.get('b').note === 'edit' && c.status().pending === 1 && c.status().full, '2 while full, an edit of a doc the account holds still goes up');
    docs.delete('a'); c.queue('a', 'del'); // the player deletes a hand
    await c.flush();
    st = c.status();
    ok(S.log.includes('POST /api/docs -a') && !S.docs.has('a'), '2 the delete is sent while full');
    ok(S.docs.has('c') && st.pending === 0 && !st.full, '2 the room it made lets the waiting save go; the flag clears');
    docs.set('d', { id: 'd' }); docs.set('e', { id: 'e' }); c.queue('d', 'set'); c.queue('e', 'set'); await c.flush();
    ok(c.status().full && c.status().pending === 2, '2 full again: queued, not lost');
  }
  /* 3 per-doc fallback: a malformed doc is dropped, a full account keeps the rest queued */
  {
    const S = server(1), docs = new Map([['a', { id: 'a' }], ['bad', { id: 'bad', bad: 1 }], ['c', { id: 'c' }]]), { c } = dev(S, docs);
    c.queue('bad', 'set'); c.queue('a', 'set'); c.queue('c', 'set');
    await c.flush();
    ok(!S.docs.has('bad') && S.docs.size === 1, '3 one oversized doc does not block the batch');
    ok(c.status().pending === 1 && c.status().full, '3 the doc refused for room stays queued');
  }
  /* 4 offline: backoff doubles, the outbox survives a restart */
  {
    const S = server(), docs = new Map([['a', { id: 'a' }]]), ls = mem(), { c, k } = dev(S, docs, ls);
    S.off = true; c.queue('a', 'set'); await c.flush();
    ok(c.status().error === 'network' && c.status().pending === 1 && c.S.wait === 2000, '4 offline: queued, retry in 2 s');
    await c.flush(); ok(c.S.wait === 4000, '4 then 4 s');
    const again = C.make({ fetch: S.fetch, ls, ss: mem(), base: 'https://api.test', setTimeout: k.set, clearTimeout: k.clear });
    again.S.getDoc = id => docs.get(id);
    ok(again.status().pending === 1 && again.signedIn, '4 a restart keeps the outbox and the account');
    S.off = false; await again.flush();
    ok(S.docs.has('a') && again.status().pending === 0, '4 back online: sent');
  }
  /* 5 a dead token signs out without a retry loop */
  {
    const S = server(), docs = new Map([['a', { id: 'a' }]]); let auth = 'x'; const { c } = dev(S, docs);
    c.S.onauth = u => { auth = u; };
    S.status401 = true; c.queue('a', 'set'); await c.flush();
    ok(!c.signedIn && auth === null && c.S.wait === 0, '5 401: signed out, no backoff');
  }
  /* 6 pull: pages, the outbox wins, deletes reported */
  {
    const S = server(), { c } = dev(S, new Map());
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5']) S.feed.push({ seq: ++S.seq, id, del: 0, data: { id } });
    S.feed.push({ seq: ++S.seq, id: 'p2', del: 1 });
    c.queue('p4', 'set');
    const r = await c.pull();
    ok(r.docs.map(d => d.id).join() === 'p1,p3,p5' && r.dels.join() === 'p2', '6 pull pages through the feed; the outbox copy wins; a delete comes as one');
    ok((await c.pull()).docs.length === 3, '6 until the page commits, the next pull brings them again (nothing is skipped if storing fails)');
    (await c.pull()).commit();
    ok((await c.pull()).docs.length === 0, '6 once committed, the next pull starts after the last seq');
  }
  /* 7 ledgers: merged with the server copy; a racing write is merged again */
  {
    const S = server(), { c } = dev(S, new Map());
    const merge = (a, b) => ({ n: [...new Set([...(a.n || []), ...(b.n || [])])].sort() }), same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    S.meta.daily = { v: { n: ['x'] }, ver: 3 };
    let v = await c.syncMeta('daily', { n: ['y'] }, merge, same);
    ok(same(v, { n: ['x', 'y'] }) && S.meta.daily.ver === 4 && same(S.meta.daily.v, v), '7 local + server merged and written on the version read');
    S.metaRace = 1; // another device writes between our read and our write
    v = await c.syncMeta('daily', { n: ['z'] }, merge, same);
    ok(same(v, { n: ['other', 'x', 'y', 'z'] }) && same(S.meta.daily.v, v), '7 a 409 merges the other device\'s write and lands');
    const n = S.log.length; v = await c.syncMeta('daily', v, merge, same);
    ok(S.log.length === n + 1, '7 nothing new: read only, no write');
  }
  /* 8 Google: the nonce stays in this tab; a grant without it signs nobody in */
  {
    const S = server(), ss = mem(), ls = mem(), k = clock();
    const c = C.make({ fetch: S.fetch, ls, ss, base: 'https://api.test', setTimeout: k.set, clearTimeout: k.clear, crypto: require('crypto').webcrypto, loc: { pathname: '/app/' } });
    await c.googleUrl(false);
    const nonce = ss.getItem('pdt-gnonce');
    const nh = Buffer.from(require('crypto').createHash('sha256').update(nonce).digest()).toString('base64url');
    ok(nonce && nonce.length === 43 && S.lastStart.nh === nh && S.lastStart.ret === '/app/', '8 start sends the nonce\'s hash and the page path, keeps the nonce');
    const r = await c.fromHash('#acct=abcdef');
    ok(r.kind === 'in' && S.lastGrant.nonce === nonce && !ss.getItem('pdt-gnonce') && c.user.id === 'u2', '8 the grant goes with the nonce, which is used up');
    const c2 = C.make({ fetch: S.fetch, ls: mem(), ss: mem(), base: 'https://api.test', setTimeout: k.set, clearTimeout: k.clear });
    S.lastGrant = null;
    const r2 = await c2.fromHash('#acct=abcdef');
    ok(r2.kind === 'error' && r2.code === 'nonce' && !S.lastGrant && !c2.signedIn, '8 a grant link opened elsewhere is not even sent');
  }
  /* 9 switching accounts drops the old account's queue */
  {
    const S = server(), ss = mem(), { c } = dev(S, new Map());
    c.queue('mine', 'set');
    const n = require('crypto').randomBytes(32).toString('base64url'); ss.setItem('pdt-gnonce', n);
    const c3 = C.make({ fetch: S.fetch, ls: (() => { const l = mem(); l.setItem('pdt-acct', JSON.stringify({ token: 't', user: { id: 'u1', name: 'A' } })); l.setItem('pdt-outbox', '{"mine":"set"}'); return l; })(), ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    await c3.fromHash('#acct=abcdef');
    ok(c3.user.id === 'u2' && c3.status().pending === 0, '9 a sign-in as another account empties the outbox');
    await c.signOut();
    ok(!c.signedIn && c.status().pending === 0, '9 sign-out empties it too');
  }
  /* 10 a 401 ends the session with its queue; a late 401 for an old token leaves the new session alone */
  {
    const S = server(), docs = new Map([['a', { id: 'a' }]]), { c } = dev(S, docs);
    c.queue('a', 'set'); S.status401 = true; await c.flush();
    ok(!c.signedIn && c.status().pending === 0, '10 401: signed out and the queue is gone');
    S.status401 = false;
    const ss = mem(); ss.setItem('pdt-gnonce', 'n'.repeat(43));
    const ls = mem(); ls.setItem('pdt-acct', JSON.stringify({ token: 'old', user: { id: 'u1', name: 'A' } }));
    const c4 = C.make({ fetch: S.fetch, ls, ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    S.slow401 = true;
    const late = c4.me().catch(e => e.status); // sent with the old token
    await c4.fromHash('#acct=abcdef');          // meanwhile: a new session (u2, tok2)
    ok(await late === 401 && c4.signedIn && c4.user.id === 'u2', '10 a 401 that answers the old token does not end the new session');
  }
  /* 11 the first upload pass survives a failed attempt and a restart */
  {
    const S = server(), ls = mem(), ss = mem(); ss.setItem('pdt-gnonce', 'n'.repeat(43));
    const c5 = C.make({ fetch: S.fetch, ls, ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    await c5.fromHash('#acct=abcdef');
    ok(c5.needsUp(), '11 a new sign-in still has this device\'s history to offer');
    const c6 = C.make({ fetch: S.fetch, ls, ss: mem(), base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    ok(c6.needsUp(), '11 still after a restart (the first pass failed)');
    c6.upDone('other'); ok(c6.needsUp(), '11 done for another account does not count');
    c6.upDone('u2'); ok(!c6.needsUp(), '11 done once that pass has run');
  }
  /* 12 Google: sign-in starts without a token, linking with one; the link grant goes with the nonce and the token */
  {
    const S = server(), ss = mem(), { c } = dev(S, new Map());
    const cc = C.make({ fetch: S.fetch, ls: (() => { const l = mem(); l.setItem('pdt-acct', JSON.stringify({ token: 'tok', user: { id: 'u1', name: 'A' } })); return l; })(), ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {}, crypto: require('crypto').webcrypto });
    await cc.googleUrl(false);
    ok(S.lastAuth === null && cc.signedIn, '12 a sign-in start carries no token and leaves the session as it was');
    await cc.googleUrl(true);
    ok(S.lastAuth === 'Bearer tok' && /^[A-Za-z0-9_-]{43}$/.test(S.lastStart.nh), '12 a link start carries the token and a nonce hash');
    const n = ss.getItem('pdt-gnonce');
    const r = await cc.fromHash('#acct-link=abcdef');
    ok(r.kind === 'linked' && S.lastLink.b.nonce === n && S.lastLink.auth === 'Bearer tok', '12 the link is finished with the nonce and the token');
    const r2 = await cc.fromHash('#acct-link=abcdef');
    ok(r2.kind === 'error' && r2.code === 'nonce', '12 a link grant opened without the nonce does nothing');
  }
  /* 13 nothing is sent before the page's lists are loaded (the outbox would look "gone") */
  {
    const S = server(), docs = new Map(), { c } = dev(S, docs);
    let ready = false; c.S.ready = () => ready;
    c.queue('a', 'set'); await c.flush();
    ok(!S.log.some(l => l.startsWith('POST')) && c.status().pending === 1, '13 not ready: nothing sent, nothing dropped');
    ready = true; docs.set('a', { id: 'a' }); await c.flush();
    ok(S.docs.has('a') && c.status().pending === 0, '13 ready: sent');
  }
  /* 14 another account signs in while a request is out: the old pass stops and touches nothing of the new one */
  {
    const S = server(), docs = new Map([['a', { id: 'a' }], ['b', { id: 'b' }]]), ls = mem(), ss = mem();
    ls.setItem('pdt-acct', JSON.stringify({ token: 'tok', user: { id: 'u1', name: 'A' } }));
    const c = C.make({ fetch: S.fetch, ls, ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    c.S.getDoc = id => docs.get(id);
    c.queue('a', 'set');
    S.hook = async () => { ss.setItem('pdt-gnonce', 'n'.repeat(43)); await c.fromHash('#acct=abcdef'); c.queue('b', 'set'); };
    await c.flush();
    ok(c.user.id === 'u2' && c.status().pending === 1 && Object.keys(JSON.parse(ls.getItem('pdt-outbox')))[0] === 'b', '14 flush: the new account\'s queue is left as it was');
    S.meta.elo = { v: { n: ['old'] }, ver: 1 };
    S.hook = async () => { await c.signOut(); };
    let err = null; try { await c.syncMeta('elo', { n: ['x'] }, (a, b) => ({ n: [...a.n, ...b.n] }), null); } catch (e) { err = e.code; }
    ok(err === 'switched' && !S.log.some(l => l.startsWith('PUT')), '14 ledger: no write once the account changed');
  }
  /* 15 ledger errors are reported, not swallowed */
  {
    const S = server(), { c } = dev(S, new Map()), merge = (a, b) => ({ n: [...new Set([...a.n, ...b.n])] });
    S.off = true; let e1 = null; try { await c.syncMeta('daily', { n: ['a'] }, merge, null); } catch (e) { e1 = e.code; }
    ok(e1 === 'network' && c.status().error === 'network', '15 offline: thrown and shown in the status');
    S.off = false; S.metaRace = 'always'; let e2 = null; try { await c.syncMeta('daily', { n: ['a'] }, merge, null); } catch (e) { e2 = e.code; }
    ok(e2 === 'conflict', '15 endless conflicts give up with an error');
    S.metaRace = 0; await c.syncMeta('daily', { n: ['a'] }, merge, null);
    ok(!c.status().error, '15 a write that lands clears it');
  }
  /* 16 pull: the latest change per id wins across pages; a newer remote copy beats a queued older one */
  {
    const S = server(), docs = new Map([['q', { id: 'q', t: 1 }]]), { c } = dev(S, docs);
    for (const id of ['x1', 'x2', 'x3']) S.feed.push({ seq: ++S.seq, id, del: 0, data: { id } });
    S.feed.push({ seq: ++S.seq, id: 'k', del: 1 });
    for (const id of ['x4', 'x5']) S.feed.push({ seq: ++S.seq, id, del: 0, data: { id } });
    S.feed.push({ seq: ++S.seq, id: 'k', del: 0, data: { id: 'k', t: 5 } }); // deleted, then saved again
    S.feed.push({ seq: ++S.seq, id: 'q', del: 0, data: { id: 'q', t: 9 } }); // edited elsewhere after this device's change
    c.queue('q', 'set');
    c.S.keepRemote = d => d.t > (docs.get(d.id) || { t: 0 }).t;
    const r = await c.pull();
    ok(r.docs.some(d => d.id === 'k') && !r.dels.includes('k'), '16 a delete then a re-save across pages ends saved');
    ok(r.docs.some(d => d.id === 'q' && d.t === 9) && c.status().pending === 1, '16 the newer remote edit wins over the queued older one');
    r.commit(new Set(['q'])); ok(c.status().pending === 0, '16 and the queued save goes once the page has stored it');
  }
  /* 17 a hand deleted here before its delete is sent (offline, or inside the upload wait) stays deleted, even when
     the account answers with its live copy and the page would take a newer one */
  {
    const S = server(), docs = new Map([['h', { id: 'h', t: 1 }]]), { c } = dev(S, docs);
    c.queue('h', 'set'); await c.flush();
    docs.delete('h'); c.queue('h', 'del');
    c.S.keepRemote = () => true;
    const r = await c.pull();
    ok(!r.docs.some(d => d.id === 'h') && c.status().pending === 1, '17 the pull does not bring it back; the delete stays queued');
    await c.flush();
    ok(!S.docs.has('h') && c.status().pending === 0, '17 the delete then lands');
  }
  /* 18 a flush asked for while one runs gets that one, which also sends what was queued meanwhile */
  {
    const S = server(), docs = new Map([['a', { id: 'a' }], ['b', { id: 'b' }]]), { c } = dev(S, docs);
    c.queue('a', 'set');
    let p2;
    S.hook = async () => { c.queue('b', 'set'); p2 = c.flush(); };
    const p1 = c.flush(); await p1;
    ok(p2 === p1 && S.docs.has('b') && c.status().pending === 0, '18 the second caller waits for the running pass, which sent both');
  }
  /* 19 ledger errors are kept per ledger, and cleared on sign-out */
  {
    const S = server(), { c } = dev(S, new Map()), merge = (a, b) => ({ n: [...new Set([...a.n, ...b.n])] });
    S.metaFail = 'elo';
    try { await c.syncMeta('elo', { n: ['a'] }, merge, null); } catch (e) { /* reported */ }
    await c.syncMeta('ladder', { n: ['b'] }, merge, null);
    ok(c.status().metaError === 'server' && c.status().pending === 0, '19 one ledger landing does not hide another one failing');
    await c.signOut();
    ok(!c.status().error && !c.status().metaError, '19 signing out clears it');
  }
  /* 20 a save queued again while its upload is out is sent again (the newer copy is never taken as sent) */
  {
    const S = server(), docs = new Map([['h', { id: 'h', v: 1 }]]), { c } = dev(S, docs);
    c.queue('h', 'set');
    S.hook = async () => { docs.set('h', { id: 'h', v: 2 }); c.queue('h', 'set'); };
    await c.flush();
    ok(S.docs.get('h').v === 2 && c.status().pending === 0, '20 the re-save during the upload is sent too');
  }
  /* 21 a full account whose room keeps shrinking: what was never accepted stays queued */
  {
    const S = server(3), docs = new Map(['a', 'b', 'c', 'd'].map(id => [id, { id }])), { c } = dev(S, docs);
    ['a', 'b', 'c', 'd'].forEach(id => c.queue(id, 'set'));
    let n = 0;
    S.hook = (() => { const h = async () => { if (n++ < 3) { S.docs.set('other' + n, {}); S.hook = h; } }; return h; })(); // another device fills a slot before each try
    await c.flush();
    const sentIds = ['a', 'b', 'c', 'd'].filter(id => S.docs.has(id));
    ok(sentIds.length + c.status().pending === 4 && c.status().full, `21 every doc is either on the account or still queued (${sentIds.length} sent, ${c.status().pending} queued)`);
  }
  /* 22 an id like a built-in name is just an id */
  {
    const S = server(), docs = new Map([['constructor', { id: 'constructor', t: 1 }]]), { c } = dev(S, docs);
    S.feed.push({ seq: ++S.seq, id: 'toString', del: 0, data: { id: 'toString' } });
    c.S.keepRemote = () => false;
    const r = await c.pull();
    ok(r.docs.some(d => d.id === 'toString') && c.status().pending === 0, '22 "toString" is not taken as queued');
    c.queue('constructor', 'set'); await c.flush();
    ok(S.docs.has('constructor') && c.status().pending === 0, '22 "constructor" syncs like any id');
  }
  /* 23 a queue left from the last visit is sent without waiting for a pull */
  {
    const S = server(), ls = mem(), docs = new Map([['a', { id: 'a' }]]);
    dev(S, docs, ls).c.queue('a', 'set');
    const k2 = clock(), c2 = C.make({ fetch: S.fetch, ls, ss: mem(), base: 'https://api.test', setTimeout: k2.set, clearTimeout: k2.clear });
    c2.S.getDoc = id => docs.get(id) || null;
    await k2.run();
    ok(S.docs.has('a') && c2.status().pending === 0, '23 a reload with a waiting queue sends it on its own');
  }
  /* 24 signing in to another account than the one this device's data belongs to: set aside, never uploaded */
  {
    const S = server(), ls = mem(), k2 = clock(), ss2 = mem();
    ls.setItem('pdt-owner', JSON.stringify('u0')); ss2.setItem('pdt-gnonce', 'n'.repeat(43));
    const c3 = C.make({ fetch: S.fetch, ls, ss: ss2, base: 'https://api.test', setTimeout: k2.set, clearTimeout: k2.clear });
    let sw3 = null; c3.S.onswitch = (from, to) => { sw3 = [from, to.id]; };
    await c3.fromHash('#acct=abcdef'); // signs in as u2
    ok(sw3 && sw3[0] === 'u0' && sw3[1] === 'u2' && !c3.needsUp() && JSON.parse(ls.getItem('pdt-owner')) === 'u2', '24 another account: the page is told to set the data aside, and nothing is offered for upload');
    await c3.signOut(); ss2.setItem('pdt-gnonce', 'n'.repeat(43)); sw3 = null;
    await c3.fromHash('#acct=abcdef');
    ok(!sw3 && c3.needsUp(), '24 the same account again: nothing set aside, its own history is offered');
  }
  /* 25 state after an account change: no stale error, no inherited backoff */
  {
    const S = server(), docs = new Map([['a', { id: 'a' }]]), { c } = dev(S, docs);
    S.off = true; c.queue('a', 'set'); await c.flush(); await c.flush();
    ok(c.S.wait === 4000, '25 backoff built up');
    S.off = false; await c.signOut();
    ok(c.S.wait === 0 && !c.status().error, '25 signing out clears the backoff and the error');
  }
  /* 26 a delete for a doc the full account had no room for still goes in the same pass */
  {
    const S = server(0), docs = new Map([['a', { id: 'a' }]]), { c } = dev(S, docs);
    c.queue('a', 'set');
    S.hook = async () => { docs.delete('a'); c.queue('a', 'del'); };
    await c.flush();
    ok(c.status().pending === 0, '26 the delete was not held back with the refused save');
  }
  /* 27 batches stay under the request size limit */
  {
    const S = server(), big = 'x'.repeat(30000), docs = new Map(Array.from({ length: 50 }, (_, i) => ['b' + i, { id: 'b' + i, big }])), { c } = dev(S, docs);
    for (const id of docs.keys()) c.queue(id, 'set');
    await c.flush();
    const sizes = S.log.filter(l => l.startsWith('POST /api/docs')).map(l => l.split(',').length);
    ok(sizes.length >= 2 && Math.max(...sizes) <= 27 && S.docs.size === 50, `27 50 docs of 30 KB go in batches under 800 KB (${sizes.join(' + ')})`);
  }
  /* 28 pruned tombstones: a device that missed them starts over */
  {
    const S = server(), { c } = dev(S, new Map());
    S.feed.push({ seq: ++S.seq, id: 'a', del: 0, data: { id: 'a' } }, { seq: ++S.seq, id: 'b', del: 0, data: { id: 'b' } });
    (await c.pull()).commit();
    S.feed.push({ seq: ++S.seq, id: 'x', del: 1 }, { seq: ++S.seq, id: 'c', del: 0, data: { id: 'c' } });
    S.pruned = 3;
    const r = await c.pull();
    ok(r.docs.map(d => d.id).sort().join() === 'a,b,c' && r.dels.join() === 'x', '28 after a resync: everything the account still has, from the start');
    ok(r.live && [...r.live].sort().join() === 'a,b,c', '28 and the ids the account still has, so the page drops the rest');
    S.pruned = 0; (await c.pull()).commit(); ok(!(await c.pull()).live, '28 an ordinary pull lists nothing');
  }
  /* 29 sign-out lets the page send what it still holds first */
  {
    const S = server(), docs = new Map(), { c } = dev(S, docs); let order = [];
    c.S.beforeOut = async () => { order.push('page'); c.queue('z', 'del'); };
    S.feed.push({ seq: ++S.seq, id: 'z', del: 0, data: { id: 'z' } }); S.docs.set('z', { id: 'z' });
    S.log = []; await c.signOut();
    const i = S.log.indexOf('POST /api/docs -z'), j = S.log.indexOf('POST /api/auth/logout');
    ok(order[0] === 'page' && i >= 0 && i < j && !S.docs.has('z'), '29 the page\'s waiting delete goes before the logout');
  }
  /* 30 commit(kept): a pulled copy the page could not store leaves the queued save */
  {
    const S = server(), docs = new Map([['q', { id: 'q', t: 1 }]]), { c } = dev(S, docs);
    S.feed.push({ seq: ++S.seq, id: 'q', del: 0, data: { id: 'q', t: 9 } });
    c.queue('q', 'set'); c.S.keepRemote = () => true;
    (await c.pull()).commit(new Set()); ok(c.status().pending === 1, '30 not stored: the queued save stays');
  }
  /* 31 switching accounts marks the wipe before the owner changes; deleting the account frees the device */
  {
    const S = server(), ls = mem(), ss = mem(); ls.setItem('pdt-owner', JSON.stringify('u0')); ss.setItem('pdt-gnonce', 'n'.repeat(43));
    const c = C.make({ fetch: S.fetch, ls, ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    let sw = 0; c.S.onswitch = () => { sw++; seen = ls.getItem('pdt-wipe'); }; let seen = null;
    await c.fromHash('#acct=abcdef');
    ok(c.user.id === 'u2' && JSON.parse(seen) === 'u0' && sw === 1 && !c.needsUp(), '31 another account: the wipe is marked before the page is told');
    await c.erase(); ok(!ls.getItem('pdt-owner') && !c.signedIn, '31 a deleted account leaves the device to whoever signs in next');
  }
  /* 32 signing out offline keeps the waiting deletes for that account's next sign-in */
  {
    const S = server(), ls = mem(), ss = mem(); ss.setItem('pdt-gnonce', 'n'.repeat(43));
    ls.setItem('pdt-acct', JSON.stringify({ token: 'tok2', user: { id: 'u2', name: 'B' }, after: 0, ver: {} }));
    const c = C.make({ fetch: S.fetch, ls, ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    c.queue('gone', 'del'); S.off = true; await c.signOut(); S.off = false;
    ok(!c.signedIn && JSON.parse(ls.getItem('pdt-leftdel')).ids.join() === 'gone', '32 kept on sign-out');
    await c.fromHash('#acct=abcdef'); ok(c.user.id === 'u2' && c.queued('gone') && !ls.getItem('pdt-leftdel'), '32 queued again on the same account');
  }
  /* 33 an expired session keeps its waiting deletes for the next sign-in */
  {
    const S = server(), ls = mem(), ss = mem(); ss.setItem('pdt-gnonce', 'n'.repeat(43));
    ls.setItem('pdt-acct', JSON.stringify({ token: 'tok2', user: { id: 'u2', name: 'B' }, after: 0, ver: {} }));
    const c = C.make({ fetch: S.fetch, ls, ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    c.queue('gone', 'del'); S.status401 = true; await c.flush(); S.status401 = false;
    ok(!c.signedIn && JSON.parse(ls.getItem('pdt-leftdel')).ids.join() === 'gone', '33 a 401 keeps the waiting deletes');
    await c.fromHash('#acct=abcdef'); ok(c.queued('gone'), '33 and they go with the next sign-in to that account');
  }
  /* 34 a ledger error clears, and the page hears it, once a retry succeeds */
  {
    const S = server(), { c } = dev(S, new Map()); let n = 0; c.S.onchange = () => n++;
    S.off = true; await c.syncMeta('elo', { a: 1 }, (a, b) => a, null).catch(() => {}); S.off = false;
    const bad = !!c.status().metaError; n = 0;
    await c.syncMeta('elo', { a: 1 }, (a, b) => a, null);
    ok(bad && !c.status().metaError && n > 0, '34 the error goes and the page repaints');
  }
  /* 35 a pull from 0 over several pages past pruned tombstones finishes (no resync loop) */
  {
    const S = server(), { c } = dev(S, new Map());
    for (let i = 0; i < 8; i++) S.feed.push({ seq: ++S.seq, id: 'p' + i, del: 0, data: { id: 'p' + i } });
    S.pruned = 7; const n0 = S.log.length;
    const r = await c.pull();
    ok(r && r.docs.length === 8 && !r.more && S.log.length - n0 <= 4, '35 every page of a scan from 0 skips the pruned check');
  }
  /* 36 a delete from elsewhere beats a queued save of the same or an older copy, not a newer one */
  {
    const S = server(), docs = new Map([['o', { id: 'o', t: 5 }], ['n', { id: 'n', t: 50 }]]), { c } = dev(S, docs);
    S.feed.push({ seq: ++S.seq, id: 'o', del: 1, stamp: '0000000:1:0:' + '5'.padStart(15, '0') }, { seq: ++S.seq, id: 'n', del: 1, stamp: '0000000:1:0:' + '9'.padStart(15, '0') });
    c.queue('o', 'set'); c.queue('n', 'set');
    const r = await c.pull(); r.commit(new Set());
    ok(r.dels.includes('o') && !r.dels.includes('n') && !c.queued('o') && c.queued('n'), '36 the stale save gives way to the delete; the newer one stays');
  }
  /* 37 another tab signed in to another account: this tab's 401 leaves that tab's session and queue alone */
  {
    const S = server(), { c, ls } = dev(S, new Map());
    c.queue('x', 'del');
    ls.setItem('pdt-acct', JSON.stringify({ token: 'tokB', user: { id: 'u9', name: 'B' }, after: 0 })); ls.setItem('pdt-outbox', JSON.stringify({ y: 'set' }));
    S.status401 = 'Bearer tok'; await c.flush().catch(() => {}); S.status401 = false;
    ok(!c.signedIn && c.moved() && JSON.parse(ls.getItem('pdt-acct')).token === 'tokB' && JSON.parse(ls.getItem('pdt-outbox')).y === 'set' && !ls.getItem('pdt-leftdel'), '37 the other tab\'s session, queue and deletes stay');
  }
  /* 38 a delete left from the last sign-out is not sent if that hand is back on the device (undone or imported again) */
  {
    const S = server(), ls = mem(), ss = mem(); ss.setItem('pdt-gnonce', 'n'.repeat(43));
    ls.setItem('pdt-leftdel', JSON.stringify({ uid: 'u2', ids: ['back', 'gone'] }));
    const c = C.make({ fetch: S.fetch, ls, ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    c.S.getDoc = id => id === 'back' ? { id } : null;
    await c.fromHash('#acct=abcdef');
    ok(c.queued('gone') && !c.queued('back'), '38 only the hand still deleted is deleted');
  }
  /* 39 a sign-in before the page has loaded its lists keeps the waiting deletes until it has */
  {
    const S = server(), ls = mem(), ss = mem(); ss.setItem('pdt-gnonce', 'n'.repeat(43));
    ls.setItem('pdt-leftdel', JSON.stringify({ uid: 'u2', ids: ['back', 'gone'] }));
    const c = C.make({ fetch: S.fetch, ls, ss, base: 'https://api.test', setTimeout: () => 0, clearTimeout: () => {} });
    let ready = false; c.S.ready = () => ready; c.S.getDoc = id => ready && id === 'back' ? { id } : null;
    await c.fromHash('#acct=abcdef');
    const early = !c.queued('gone') && !!ls.getItem('pdt-leftdel');
    ready = true; c.takeLeft();
    ok(early && c.queued('gone') && !c.queued('back') && !ls.getItem('pdt-leftdel'), '39 matched once the lists are in');
  }
  /* 40 another tab of the same account queued a change: it goes from this tab too */
  {
    const S = server(), { c, ls } = dev(S, new Map());
    ls.setItem('pdt-outbox', JSON.stringify({ z: 'del' })); c.mergeOutbox();
    ok(c.queued('z'), '40 taken into this tab\'s queue');
  }
  console.log(`${pass} passed, ${fail} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  process.exit(fail ? 1 : 0);
})();
