#!/usr/bin/env node
/* Example coach proxy (zero dependencies, Node 18+). The page POSTs { prompt, level } to /api/coach; this forwards
   the prompt to an OpenAI-compatible Chat Completions API and streams the answer back as server-sent events:
     data: {"text":"<next piece>"}
     data: [DONE]
   The API key stays on the server: it is read from the environment, never sent to the browser.

   Environment:
     COACH_BASE_URL   e.g. https://api.openai.com/v1 or http://127.0.0.1:11434/v1 (required)
     COACH_MODEL      model id (required)
     COACH_API_KEY    bearer key, if the API needs one
     COACH_PORT       port when run on its own (default 8787); COACH_ORIGIN   allowed browser origin for CORS

   Two ways to run it:
     1. Same origin as the app (no CORS): COACH_BASE_URL=… COACH_MODEL=… node server.js
        server.js mounts this handler at /api/coach when COACH_BASE_URL is set.
     2. On its own: COACH_BASE_URL=… COACH_MODEL=… COACH_ORIGIN=http://127.0.0.1:8080 node examples/coach-proxy.js
        then set the coach proxy URL in Settings to http://127.0.0.1:8787/api/coach. */
'use strict';
const http = require('http');

const LIMIT = 64 * 1024; // a coach prompt is a few hundred words
// keep in step with PT.COACH_SYSTEM in public/js/coach_features.js
const SYSTEM = "You are a sharp no-limit hold'em coach. Use only the facts and numbers supplied; never invent or estimate ranges, equities, frequencies or statistics. Teach the mechanism behind the numbers (what the opponent's range holds, who folds and who calls, outs, blockers, position, stack depth, ICM, as far as the facts given cover them): do not just restate the EV ranking, and never give circular advice such as 'trust the engine'. Follow the requested format exactly.";

function readJSON(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', c => { n += c.length; if (n > LIMIT) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch (e) { reject(Object.assign(new Error('bad json'), { status: 400 })); } });
    req.on('error', reject);
  });
}
function cors(req, res) {
  const allow = process.env.COACH_ORIGIN;
  if (allow && req.headers.origin === allow) {
    res.setHeader('Access-Control-Allow-Origin', allow);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  res.setHeader('Cross-Origin-Resource-Policy', allow ? 'cross-origin' : 'same-origin');
}
function fail(res, status, message) {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { message } }));
}

/* Pull the text deltas out of an upstream SSE stream */
async function* deltas(body) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try { const j = JSON.parse(data), t = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content; if (t) yield t; } catch (e) { /* keep-alive or partial */ }
    }
  }
}

async function handle(req, res) {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method !== 'POST') return fail(res, 405, 'POST only');
  const base = (process.env.COACH_BASE_URL || '').replace(/\/+$/, ''), model = process.env.COACH_MODEL;
  if (!base || !model) return fail(res, 500, 'Set COACH_BASE_URL and COACH_MODEL on the server.');
  let body;
  try { body = await readJSON(req); } catch (e) { return fail(res, e.status || 400, e.message); }
  const prompt = typeof body.prompt === 'string' ? body.prompt.slice(0, 8000) : '';
  if (!prompt) return fail(res, 400, 'prompt is required');
  const ctl = new AbortController();
  res.on('close', () => ctl.abort()); // the page stopped reading (Stop, new hand): stop the upstream call too
  let up;
  try {
    up = await fetch(base + '/chat/completions', {
      method: 'POST', signal: ctl.signal,
      headers: Object.assign({ 'Content-Type': 'application/json' }, process.env.COACH_API_KEY ? { Authorization: 'Bearer ' + process.env.COACH_API_KEY } : {}),
      body: JSON.stringify({ model, stream: true, temperature: 0.4, max_tokens: 700, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }] })
    });
  } catch (e) { return ctl.signal.aborted ? res.end() : fail(res, 502, 'Could not reach the model API.'); }
  if (!up.ok) return fail(res, up.status === 401 || up.status === 403 ? 502 : up.status === 429 ? 429 : 502, 'The model API answered HTTP ' + up.status + '.');
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  try { for await (const t of deltas(up.body)) res.write('data: ' + JSON.stringify({ text: t }) + '\n\n'); }
  catch (e) { if (!ctl.signal.aborted) res.write('data: ' + JSON.stringify({ error: { message: 'The model API stream broke off.' } }) + '\n\n'); }
  res.end('data: [DONE]\n\n');
}

module.exports = { handle, deltas };

if (require.main === module) {
  const port = +process.env.COACH_PORT || 8787;
  http.createServer((req, res) => {
    if ((req.url || '').split('?')[0] !== '/api/coach') return fail(res, 404, 'Not found');
    handle(req, res).catch(() => fail(res, 500, 'proxy error'));
  }).listen(port, '127.0.0.1', () => console.log(`Coach proxy: http://127.0.0.1:${port}/api/coach → ${process.env.COACH_BASE_URL || '(set COACH_BASE_URL)'}`));
}
