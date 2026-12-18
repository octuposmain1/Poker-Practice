/* Shared helpers for the API's routes */
export const BODY_MAX = 1 << 20;
export const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
export const rand = n => b64u(crypto.getRandomValues(new Uint8Array(n)));
export const bytes = s => new TextEncoder().encode(s).length; // limits are in UTF-8 bytes
export const sha = async s => b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

/* extra: more fields for the error's JSON body (it goes out with the same CORS headers as every error) */
export class HttpError extends Error { constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra || null; } }
export const fail = (status, code, extra) => { throw new HttpError(status, code, extra); };

export const origins = env => String(env.ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
export const json = (body, status, extra) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra } });

/* The body as text, read with a running count, so a body without Content-Length cannot be bigger than the limit either */
export async function rawText(req) {
  const n = +req.headers.get('Content-Length');
  if (n > BODY_MAX) fail(413, 'too_large');
  const rd = req.body ? req.body.getReader() : null, parts = [];
  let got = 0;
  if (rd) for (;;) { const { value, done } = await rd.read(); if (done) break; got += value.length; if (got > BODY_MAX) { rd.cancel().catch(() => {}); fail(413, 'too_large'); } parts.push(value); }
  const all = new Uint8Array(got); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  return new TextDecoder().decode(all);
}
export async function body(req) {
  const t = await rawText(req);
  try { const v = JSON.parse(t || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) fail(400, 'bad_json'); return v; }
  catch (e) { if (e instanceof HttpError) throw e; fail(400, 'bad_json'); }
}

/* The page that asks: its origin must be listed, and its host is the passkey's domain (rpID) */
export function site(req, env) {
  const o = req.headers.get('Origin');
  if (!o || !origins(env).includes(o)) fail(403, 'origin');
  return { origin: o, rp: new URL(o).hostname };
}
/* A page path on the listed site to come back to (never another host) */
const RET_RE = /^\/[A-Za-z0-9_./-]{0,200}$/;
export const retOf = v => (typeof v === 'string' && RET_RE.test(v) && !v.includes('..') && !v.startsWith('//') ? v : '/');
