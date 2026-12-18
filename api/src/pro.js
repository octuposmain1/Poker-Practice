/* W2.2b (ADR-016): the Pro plan through Stripe (Checkout, Billing Portal, webhooks; plain REST, no Stripe.js on the
   page), and the account coach: the page sends one decision's facts, never a prompt; the prompt is built here with the
   page's own builder (public/js/coach_prompt.js), answered by the Claude API, cached, and limited per day by plan. */
import '../../public/js/coach_prompt.js';
import { sha, fail, body, rawText, site, retOf } from './lib.js';

const COACHP = globalThis.COACHP;
const DAY_MS = 86400000, CACHE_MS = 30 * DAY_MS, SIG_TOLERANCE_S = 300;
const PRO_STATUS = ['active', 'trialing', 'past_due']; // past_due: Stripe is still retrying the card
const FALLBACK_MODELS = ['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1'];

export const billingOn = env => !!(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET && env.STRIPE_PRICE_MONTH && env.STRIPE_PRICE_YEAR);
export const coachOn = env => !!env.ANTHROPIC_API_KEY;
export const prices = env => ({ month: env.PRICE_LABEL_MONTH || '$14 / month', year: env.PRICE_LABEL_YEAR || '$99 / year' });
export function quota(env, plan) {
  const v = plan === 'pro' ? env.COACH_PRO_DAY : env.COACH_FREE_DAY;
  return v == null || v === '' || !isFinite(+v) ? (plan === 'pro' ? 40 : 5) : Math.max(0, Math.floor(+v)); // 0 turns it off for that plan
}

/* ---------- Stripe ---------- */
function form(o, pre = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(o)) {
    const key = pre ? `${pre}[${k}]` : k;
    if (v == null) continue;
    if (typeof v === 'object') form(v, key, out); else out.append(key, String(v));
  }
  return out;
}
async function stripe(env, method, path, params, idem) {
  const h = { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY };
  if (idem) h['Idempotency-Key'] = idem;
  let r;
  const init = { method, headers: h };
  if (params && method !== 'GET') { h['Content-Type'] = 'application/x-www-form-urlencoded'; init.body = form(params).toString(); }
  try { r = await fetch((env.STRIPE_API || 'https://api.stripe.com') + path, init); } catch (e) { fail(502, 'billing'); }
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) { console.error('stripe', method, path, r.status, j && j.error && j.error.type); fail(502, 'billing'); }
  return j;
}
export async function billingOf(env, user) { return env.DB.prepare('SELECT * FROM billing WHERE user = ?').bind(user).first(); }
async function customerOf(env, u) {
  const b = await billingOf(env, u.user);
  if (b) return b.customer;
  const c = await stripe(env, 'POST', '/v1/customers', { metadata: { user: u.user } }, 'cust-' + u.user);
  await env.DB.prepare('INSERT INTO billing (user, customer, updated) VALUES (?, ?, ?) ON CONFLICT (user) DO NOTHING').bind(u.user, c.id, Date.now()).run();
  return (await billingOf(env, u.user)).customer;
}
export async function checkout(req, env, u) {
  if (!billingOn(env)) fail(404, 'billing_off');
  const s = site(req, env), b = await body(req);
  if (b.interval !== 'month' && b.interval !== 'year') fail(400, 'interval');
  const cur = await billingOf(env, u.user);
  if (u.plan === 'pro' && cur && PRO_STATUS.includes(cur.status)) fail(409, 'already_pro');
  if (cur && cur.customer) { // a subscription Stripe has and this API has not heard of yet, or a paused one: never a second
    const all = await stripe(env, 'GET', '/v1/subscriptions?customer=' + encodeURIComponent(cur.customer) + '&status=all&limit=100');
    const open = ((all && all.data) || []).find(x => x && (PRO_STATUS.includes(x.status) || x.status === 'paused' || x.status === 'incomplete'));
    if (open) { await syncSub(env, open.id, null); fail(409, open.status === 'paused' ? 'paused' : 'already_pro'); }
  }
  const back = s.origin + retOf(b.ret);
  const cs = await stripe(env, 'POST', '/v1/checkout/sessions', {
    mode: 'subscription', customer: await customerOf(env, u), client_reference_id: u.user,
    line_items: { 0: { price: b.interval === 'year' ? env.STRIPE_PRICE_YEAR : env.STRIPE_PRICE_MONTH, quantity: 1 } },
    subscription_data: { metadata: { user: u.user } }, allow_promotion_codes: 'true',
    success_url: back + '#pro=ok', cancel_url: back + '#pro=cancel',
  });
  return { url: cs.url };
}
export async function portal(req, env, u) {
  if (!billingOn(env)) fail(404, 'billing_off');
  const s = site(req, env), b = await body(req), cur = await billingOf(env, u.user);
  if (!cur) fail(404, 'no_billing');
  const ps = await stripe(env, 'POST', '/v1/billing_portal/sessions', { customer: cur.customer, return_url: s.origin + retOf(b.ret) });
  return { url: ps.url };
}

/* Stripe-Signature: t=<unix s>,v1=<hex HMAC-SHA256 of "t.payload">[,v1=…] */
const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
function same(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
export async function verifySig(secret, header, payload, nowS) {
  const parts = String(header || '').split(',').map(x => x.trim().split('='));
  const t = +(parts.find(p => p[0] === 't') || [])[1], v1 = parts.filter(p => p[0] === 'v1').map(p => p[1] || '');
  if (!t || !v1.length || Math.abs(nowS - t) > SIG_TOLERANCE_S) return false;
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const want = hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(t + '.' + payload)));
  return v1.some(v => same(v, want));
}
/* The plan follows the subscription as Stripe has it now (fetched again, so events out of order cannot undo a newer state) */
async function syncSub(env, subId, refUser) {
  if (typeof subId !== 'string' || !/^sub_[A-Za-z0-9]+$/.test(subId)) return;
  let sub = await stripe(env, 'GET', '/v1/subscriptions/' + subId);
  let b = await env.DB.prepare('SELECT * FROM billing WHERE customer = ?').bind(sub.customer).first();
  if (!b) {
    // a customer this API made always has a row; otherwise trust only a user named by our own checkout
    const uid = refUser || (sub.metadata && sub.metadata.user);
    if (!uid || !await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(uid).first()) return;
    await env.DB.prepare('INSERT INTO billing (user, customer, updated) VALUES (?, ?, ?) ON CONFLICT (user) DO NOTHING').bind(uid, sub.customer, Date.now()).run();
    b = await env.DB.prepare('SELECT * FROM billing WHERE customer = ?').bind(sub.customer).first();
    if (!b) return;
  }
  let on = PRO_STATUS.includes(sub.status);
  if (!on) { // another subscription of this customer still paying (two checkouts): Pro follows that one
    const all = await stripe(env, 'GET', '/v1/subscriptions?customer=' + encodeURIComponent(sub.customer) + '&status=all&limit=100');
    const live = ((all && all.data) || []).find(x => x && x.id !== sub.id && PRO_STATUS.includes(x.status));
    if (live) { sub = live; on = true; }
  }
  const item = sub.items && sub.items.data && sub.items.data[0];
  // a cancellation from the Billing Portal can set cancel_at (a time) with cancel_at_period_end false
  const ending = !!(sub.cancel_at_period_end || sub.cancel_at);
  const end = ((sub.cancel_at || sub.current_period_end || (item && item.current_period_end)) || 0) * 1000;
  await env.DB.batch([
    env.DB.prepare('UPDATE billing SET sub = ?, status = ?, period_end = ?, cancel_end = ?, updated = ? WHERE user = ?').bind(sub.id, sub.status, end, ending ? 1 : 0, Date.now(), b.user),
    env.DB.prepare('UPDATE users SET plan = ? WHERE id = ?').bind(on ? 'pro' : 'free', b.user),
  ]);
}
export async function webhook(req, env) {
  if (!billingOn(env)) fail(404, 'billing_off');
  const raw = await rawText(req);
  if (!await verifySig(env.STRIPE_WEBHOOK_SECRET, req.headers.get('Stripe-Signature'), raw, Math.floor(Date.now() / 1000))) fail(400, 'signature');
  let ev; try { ev = JSON.parse(raw); } catch (e) { fail(400, 'bad_json'); }
  const o = ev && ev.data && ev.data.object;
  if (!o) return { received: true };
  if (ev.type === 'checkout.session.completed' && o.mode === 'subscription') await syncSub(env, o.subscription, o.client_reference_id);
  else if (/^customer\.subscription\.(created|updated|deleted|paused|resumed)$/.test(ev.type)) await syncSub(env, o.id, null);
  return { received: true };
}
/* Account deletion: stop billing first, so no charge outlives the account. Every open subscription Stripe has for the
   customer, as Stripe has them now: one whose webhook has not landed yet, a paused one, or a second from two checkouts */
const ENDED = ['canceled', 'incomplete_expired'];
export async function cancelBilling(env, user) {
  const b = await billingOf(env, user);
  if (!b || !b.customer) return;
  if (!env.STRIPE_SECRET_KEY) fail(503, 'billing_off'); // a paying customer is never deleted without reaching Stripe
  const list = await stripe(env, 'GET', '/v1/subscriptions?customer=' + encodeURIComponent(b.customer) + '&status=all&limit=100');
  for (const s of (list && list.data) || []) if (s && typeof s.id === 'string' && !ENDED.includes(s.status)) await stripe(env, 'DELETE', '/v1/subscriptions/' + s.id, null, 'cancel-' + s.id);
  // a checkout tab still open would start a subscription for an account that is gone
  const open = await stripe(env, 'GET', '/v1/checkout/sessions?customer=' + encodeURIComponent(b.customer) + '&status=open&limit=100');
  for (const cs of (open && open.data) || []) if (cs && typeof cs.id === 'string') await stripe(env, 'POST', '/v1/checkout/sessions/' + cs.id + '/expire', {}, 'expire-' + cs.id);
}

/* ---------- the account coach ---------- */
export async function coachAsk(req, env, u) {
  if (!coachOn(env)) fail(404, 'coach_off');
  const b = await body(req);
  let f;
  try { f = COACHP.check(b.facts); } catch (e) { if (e instanceof COACHP.FactError) fail(400, 'facts', { field: e.field }); throw e; }
  const limit = quota(env, u.plan);
  if (limit <= 0) fail(429, 'quota', { limit: 0, plan: u.plan }); // off for this plan: cached answers too
  const prompt = COACHP.build(f), model = env.COACH_MODEL || 'claude-opus-5-5', now = Date.now();
  const k = await sha(model + '\n' + prompt);
  const hit = await env.DB.prepare('SELECT text FROM coach_cache WHERE k = ? AND created > ?').bind(k, now - CACHE_MS).first();
  if (hit) return { text: hit.text, cached: true };
  const day = new Date(now).toISOString().slice(0, 10);
  const used = await env.DB.prepare('INSERT INTO coach_use (user, day, n) VALUES (?, ?, 1) ON CONFLICT (user, day) DO UPDATE SET n = n + 1 WHERE n < ? RETURNING n')
    .bind(u.user, day, limit).first();
  if (!used || used.n > limit) fail(429, 'quota', { limit, plan: u.plan });
  const refund = () => env.DB.prepare('UPDATE coach_use SET n = n - 1 WHERE user = ? AND day = ? AND n > 0').bind(u.user, day).run();
  let text;
  try { text = await claude(env, model, prompt); } catch (e) { await refund(); throw e; }
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO coach_cache (k, text, created) VALUES (?, ?, ?)').bind(k, text, now),
    env.DB.prepare('DELETE FROM coach_cache WHERE created < ?').bind(now - CACHE_MS),
    env.DB.prepare('DELETE FROM coach_use WHERE user = ? AND day < ?').bind(u.user, new Date(now - DAY_MS).toISOString().slice(0, 10)),
  ]);
  return { text, left: limit - used.n };
}
/* One Messages API call. Thinking stays adaptive at low effort (a short explanation); on a model that has them, a
   refusal falls back server-side to the model Anthropic picks for that kind of refusal. */
async function claude(env, model, prompt) {
  const fb = FALLBACK_MODELS.includes(model);
  const h = { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
  if (fb) h['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  const req = { model, max_tokens: 2048, system: COACHP.SYSTEM, messages: [{ role: 'user', content: prompt }] };
  const effort = env.COACH_EFFORT == null ? 'low' : String(env.COACH_EFFORT); // '' leaves it out, for a model without effort
  if (effort) req.output_config = { effort };
  if (fb) req.fallbacks = 'default';
  let r;
  try { r = await fetch((env.ANTHROPIC_BASE || 'https://api.anthropic.com') + '/v1/messages', { method: 'POST', headers: h, body: JSON.stringify(req), signal: AbortSignal.timeout(60000) }); }
  catch (e) { fail(503, 'busy'); }
  const j = await r.json().catch(() => null);
  if (r.status === 429 || r.status === 529 || r.status === 503) fail(429, 'busy');
  if (!r.ok || !j) { console.error('coach', r.status, j && j.error && j.error.type); fail(502, 'upstream'); }
  if (j.stop_reason === 'refusal') fail(502, 'refused');
  const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
  if (!text) fail(502, 'upstream');
  return text.slice(0, 4000);
}
