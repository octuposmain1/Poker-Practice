/* The AI coach, behind one interface: COACH.ask(prompt, { level, signal, onText }) → Promise<{ text }>.
   Providers:
     claude  window.claude.use('sample'), when the page runs inside claude.ai
     proxy   your own endpoint (default /api/coach): POST { prompt, level }, answers with text/event-stream
             (data: {"text":"<delta>"} … data: [DONE]), text/plain chunks, or JSON { text }. See examples/coach-proxy.js.
     openai  any OpenAI-compatible Chat Completions API: base URL + model + optional API key, streamed with SSE.
     account the signed-in account's coach (api/, ADR-016): sends the decision's facts (opts.facts), never a prompt,
             through the hook set with setAccount({ ready(), ask(facts, level) → { text } }), with a daily quota.
   Settings live in localStorage "pdt-coach". The API key is kept in sessionStorage (forgotten when the tab closes)
   unless "remember" is ticked, which moves it to localStorage. No key is ever built into the page.
   Errors carry a code: not_granted, auth, rate_limited, network (often CORS), http, bad_response, unconfigured.
   Works in browsers and in Node (tests pass fetch and storage). Global: COACH. */
(function (root) {
'use strict';
const CFG_KEY = 'pdt-coach', KEY_KEY = 'pdt-coach-key';
const DEF = { mode: 'auto', proxyUrl: '/api/coach', baseUrl: '', model: '', keyPersist: false };
const MODES = ['auto', 'claude', 'account', 'proxy', 'openai', 'off'];
const SYSTEM = "You are a concise no-limit hold'em coach. Follow the user's format instructions exactly and use only the numbers they give.";

function make(env) {
  env = env || {};
  const g = k => (k in env ? env[k] : root[k]);
  const store = k => { try { return g(k) || null; } catch (e) { return null; } };
  const ls = store('localStorage'), ss = store('sessionStorage');
  const get = (s, k) => { try { return s ? s.getItem(k) : null; } catch (e) { return null; } };
  const set = (s, k, v) => { try { if (s) { if (v == null || v === '') s.removeItem(k); else s.setItem(k, v); } } catch (e) { /* blocked */ } };
  const C = { claudeFn: null, claudeTried: false, denied: false, acct: null };
  const acctOn = () => { try { return !!(C.acct && C.acct.ready()); } catch (e) { return false; } };

  function cfg() {
    let c = {};
    try { c = JSON.parse(get(ls, CFG_KEY)) || {}; } catch (e) { c = {}; }
    const o = Object.assign({}, DEF, c);
    if (!MODES.includes(o.mode)) o.mode = 'auto';
    for (const k of ['proxyUrl', 'baseUrl', 'model']) o[k] = typeof o[k] === 'string' ? o[k].trim() : DEF[k];
    o.keyPersist = !!o.keyPersist;
    return o;
  }
  const key = () => (cfg().keyPersist ? get(ls, KEY_KEY) : get(ss, KEY_KEY)) || get(ss, KEY_KEY) || '';
  /* Save settings; key undefined leaves it as it is, '' clears it. The key is never written to both places. */
  function save(next, newKey) {
    const old = cfg(), c = Object.assign({}, old, next);
    const k = newKey === undefined ? key() : String(newKey).trim();
    set(ls, CFG_KEY, JSON.stringify({ mode: c.mode, proxyUrl: c.proxyUrl, baseUrl: c.baseUrl, model: c.model, keyPersist: !!c.keyPersist }));
    if (c.keyPersist) { set(ls, KEY_KEY, k); set(ss, KEY_KEY, null); } else { set(ss, KEY_KEY, k); set(ls, KEY_KEY, null); }
    return cfg();
  }
  async function init() {
    if (C.claudeTried) return C.claudeFn;
    C.claudeTried = true;
    const cl = g('claude');
    try { C.claudeFn = cl && typeof cl.use === 'function' ? await cl.use('sample') : null; } catch (e) { C.claudeFn = null; }
    return C.claudeFn;
  }
  /* Which provider answers: auto picks Claude when the page runs inside claude.ai, then a configured OpenAI-compatible
     API, then a proxy URL the user typed (the default /api/coach is only used when chosen, as static hosts have none). */
  function provider() {
    const c = cfg();
    if (c.mode === 'off') return null;
    if (c.mode === 'claude') return C.claudeFn && !C.denied ? 'claude' : null;
    if (c.mode === 'proxy') return c.proxyUrl ? 'proxy' : null;
    if (c.mode === 'openai') return c.baseUrl && c.model ? 'openai' : null;
    if (c.mode === 'account') return acctOn() ? 'account' : null;
    if (C.claudeFn && !C.denied) return 'claude';
    if (c.baseUrl && c.model) return 'openai';
    if (c.proxyUrl && c.proxyUrl !== DEF.proxyUrl) return 'proxy';
    if (acctOn()) return 'account';
    return null;
  }
  const ready = () => !!provider();
  function name() { const p = provider(); return p === 'claude' ? 'Claude' : p === 'account' ? 'your account\'s coach' : 'the coach'; }
  /* Why the coach is off, for a muted hint */
  function hint() {
    const c = cfg();
    if (C.denied) return 'The AI coach is off because Claude access was not allowed for this page. Choose another coach in Settings.';
    if (c.mode === 'off') return 'The AI coach is turned off in Settings.';
    if (c.mode === 'claude') return 'The AI coach is set to Claude, which works when this page is opened from its claude.ai link. Choose another coach in Settings.';
    if (c.mode === 'openai') return 'Add the API base URL and model for the AI coach in Settings.';
    if (c.mode === 'proxy') return 'Add the coach proxy URL in Settings.';
    if (c.mode === 'account') return C.acct ? 'Sign in to your account in Settings to use its AI coach.' : 'This site has no account coach. Choose another coach in Settings.';
    if (C.acct) return 'Sign in to your account in Settings to use the AI coach, or choose your own proxy or an OpenAI-compatible API there.';
    return 'The AI coach is not set up. Choose Claude, your own proxy or an OpenAI-compatible API in Settings.';
  }
  const err = (code, message, extra) => Object.assign(new Error(message), { code }, extra || {});
  function httpErr(status) {
    if (status === 401 || status === 403) return err('auth', 'The coach endpoint refused the request (HTTP ' + status + '). Check the API key.', { status });
    if (status === 429) return err('rate_limited', 'The coach endpoint is busy (HTTP 429).', { status });
    return err('http', 'The coach endpoint answered HTTP ' + status + '.', { status });
  }
  function joinUrl(base) {
    const b = base.replace(/\/+$/, '');
    return /\/chat\/completions$/.test(b) ? b : b + '/chat/completions';
  }
  /* Text from one SSE data payload: our proxy's {text}, OpenAI chunks, or plain text */
  function deltaOf(data) {
    if (data === '[DONE]') return null;
    let j;
    try { j = JSON.parse(data); } catch (e) { return data; }
    if (j == null) return '';
    if (typeof j === 'string') return j;
    if (typeof j.text === 'string') return j.text;
    if (typeof j.delta === 'string') return j.delta;
    const ch = j.choices && j.choices[0];
    if (ch) { if (ch.delta && typeof ch.delta.content === 'string') return ch.delta.content; if (ch.message && typeof ch.message.content === 'string') return ch.message.content; if (typeof ch.text === 'string') return ch.text; return ''; }
    if (j.error) throw err('http', 'The coach endpoint reported an error: ' + String(j.error.message || j.error).slice(0, 200));
    return '';
  }
  /* SSE parser over a stream of string chunks. Calls onData(payload) per event; returns when the stream ends. */
  function sseParser(onData) {
    let buf = '', data = [];
    const line = l => {
      if (l === '') { if (data.length) { const d = data.join('\n'); data = []; onData(d); } return; }
      if (l[0] === ':') return; // comment / keep-alive
      const i = l.indexOf(':'), field = i < 0 ? l : l.slice(0, i), val = i < 0 ? '' : l.slice(i + 1).replace(/^ /, '');
      if (field === 'data') data.push(val);
    };
    return {
      push(chunk) { buf += chunk; let m; while ((m = buf.search(/\r\n|\r|\n/)) >= 0) { const nl = buf[m] === '\r' && buf[m + 1] === '\n' ? 2 : 1; line(buf.slice(0, m)); buf = buf.slice(m + nl); } },
      end() { if (buf) line(buf); buf = ''; line(''); }
    };
  }
  /* Read a fetch Response: SSE, JSON or plain text; streams through onText({ text }) with the text so far */
  async function readBody(res, onText, signal) {
    const type = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
    let text = '', done = false;
    const emit = d => { if (d == null) { done = true; return; } if (d) { text += d; if (onText) onText({ text }); } };
    if (/application\/json/i.test(type)) {
      const j = await res.json();
      const t = j && (typeof j.text === 'string' ? j.text : j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : null);
      if (typeof t !== 'string') { if (j && j.error) throw err('http', 'The coach endpoint reported an error: ' + String(j.error.message || j.error).slice(0, 200)); throw err('bad_response', 'The coach endpoint sent JSON without text.'); }
      emit(t); return { text };
    }
    const sse = /text\/event-stream/i.test(type), p = sse ? sseParser(d => { if (!done) emit(deltaOf(d)); }) : null;
    const feed = s => { if (p) p.push(s); else emit(s); };
    if (res.body && typeof res.body.getReader === 'function') {
      const rd = res.body.getReader(), dec = new TextDecoder();
      try {
        while (!done) {
          if (signal && signal.aborted) throw err('aborted', 'aborted', { name: 'AbortError' });
          const { value, done: end } = await rd.read();
          if (end) break;
          feed(dec.decode(value, { stream: true }));
        }
        feed(dec.decode());
      } finally { try { rd.releaseLock(); } catch (e) { /* already released */ } }
    } else feed(await res.text());
    if (p) p.end();
    return { text };
  }
  async function post(url, body, headers, signal) {
    const f = g('fetch');
    if (typeof f !== 'function') throw err('network', 'This browser cannot make network requests.');
    let res;
    try { res = await f(url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json, text/plain' }, headers), body: JSON.stringify(body), signal, mode: 'cors', credentials: 'same-origin' }); }
    catch (e) {
      if (signal && signal.aborted || (e && e.name === 'AbortError')) throw Object.assign(err('aborted', 'aborted'), { name: 'AbortError' });
      throw err('network', 'Could not reach the coach endpoint. If it is on another site, it must allow requests from this page (CORS).', { cause: e });
    }
    if (!res.ok) throw httpErr(res.status);
    return res;
  }

  async function ask(prompt, opts) {
    opts = opts || {};
    const { signal, onText, level } = opts;
    await init();
    const p = provider(), c = cfg();
    if (!p) throw err('unconfigured', hint());
    if (p === 'claude') {
      try { return await C.claudeFn(prompt, { signal, modelTier: 'default', onText }); }
      catch (e) { if (e && e.code === 'not_granted') C.denied = true; throw e; }
    }
    if (p === 'account') {
      if (!opts.facts) throw err('unconfigured', 'The account coach explains graded decisions only.');
      let r;
      const aerr = (code, message, extra) => err(code, message, Object.assign({ provider: 'account' }, extra)); // the account's own words, even once a 401 has signed it out
      try { r = await C.acct.ask(opts.facts, level || 'intermediate', signal); }
      catch (e) {
        if (signal && signal.aborted) throw e;
        const err = aerr, st = e && e.status;
        if (st === 429 && e.code === 'quota') throw err('quota', e.body && e.body.limit === 0 ? 'The account coach is not offered on your plan.' : e.body && e.body.plan === 'pro' ? `You have used today's ${e.body.limit} coach answers. They reset at midnight UTC.` : `You have used today's ${(e.body && e.body.limit) || 'free'} coach answers. Pro raises the limit; see Settings → Account.`, { status: 429 });
        if (st === 429 || st === 503) throw err('rate_limited', 'The coach is busy. Try again in a minute.', { status: st });
        if (st === 401) throw err('auth', 'Your account session ended. Sign in again in Settings.', { status: 401 });
        if (!st) throw err('network', 'Could not reach your account.');
        throw err('http', 'The account coach could not answer (HTTP ' + st + ').', { status: st });
      }
      if (!r || typeof r.text !== 'string') throw err('bad_response', 'The account coach sent no text.');
      if (onText) onText({ text: r.text });
      return { text: r.text };
    }
    if (p === 'proxy') return readBody(await post(c.proxyUrl, { prompt, level: level || 'intermediate' }, {}, signal), onText, signal);
    const k = key(), headers = k ? { Authorization: 'Bearer ' + k } : {};
    const body = { model: c.model, stream: true, temperature: 0.4, max_tokens: 700, messages: [{ role: 'system', content: (root.PT && root.PT.COACH_SYSTEM) || SYSTEM }, { role: 'user', content: prompt }] };
    return readBody(await post(joinUrl(c.baseUrl), body, headers, signal), onText, signal);
  }

  const setAccount = a => { C.acct = a || null; };
  return Object.assign(C, { setAccount, cfg, save, key, init, provider, ready, name, hint, ask, sseParser, deltaOf, joinUrl, DEF, MODES, CFG_KEY, KEY_KEY });
}

root.COACH = make();
root.COACH.make = make;
})(typeof window !== 'undefined' ? window : globalThis);
