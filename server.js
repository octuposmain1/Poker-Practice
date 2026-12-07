#!/usr/bin/env node
/* Zero-dependency static dev server for public/, with the same cross-origin isolation headers as the hosting
   configs (public/_headers for Cloudflare Pages / Netlify, vercel.json for Vercel).
   Usage: node server.js   then open http://127.0.0.1:8080   (PORT and HOST env vars override). */
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');

const ROOT = path.resolve(__dirname, 'public');
const HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff'
};
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.map': 'application/json; charset=utf-8'
};

function send(res, code, body, type, head) {
  res.writeHead(code, Object.assign({}, HEADERS, { 'Content-Type': type, 'Cache-Control': 'no-cache' }));
  res.end(head ? undefined : body);
}

/* Resolve a URL path inside ROOT; null for anything that escapes it or cannot be decoded. */
function resolvePath(urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath.split('?')[0].split('#')[0]); } catch (e) { return null; }
  if (p.includes('\0')) return null;
  const full = path.resolve(ROOT, '.' + path.posix.normalize('/' + p.replace(/\\/g, '/')));
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) return null;
  return full;
}

/* With COACH_BASE_URL set, the example coach proxy answers /api/coach on this same origin (no CORS needed) */
const coach = process.env.COACH_BASE_URL ? require('./examples/coach-proxy.js') : null;

function handler(req, res) {
  if (coach && (req.url || '').split('?')[0] === '/api/coach') {
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    return coach.handle(req, res).catch(() => { if (!res.headersSent) send(res, 500, 'coach proxy error', MIME['.txt']); else res.end(); });
  }
  const head = req.method === 'HEAD';
  if (req.method !== 'GET' && !head) { res.setHeader('Allow', 'GET, HEAD'); return send(res, 405, 'Method not allowed', MIME['.txt'], head); }
  let file = resolvePath(req.url || '/');
  if (!file) return send(res, 400, 'Bad request', MIME['.txt'], head);
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) { file = path.join(file, 'index.html'); return fs.stat(file, (e2, st2) => serve(e2, st2)); }
    serve(err, st);
  });
  function serve(err, st) {
    if (err || !st.isFile()) return send(res, 404, 'Not found', MIME['.txt'], head);
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, Object.assign({}, HEADERS, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-cache' }));
    if (head) return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }
}

const createServer = () => http.createServer(handler);
module.exports = { createServer, handler, resolvePath, HEADERS, MIME, ROOT };

if (require.main === module) {
  const port = +process.env.PORT || 8080, host = process.env.HOST || '127.0.0.1';
  createServer().listen(port, host, () => console.log(`Poker Decision Trainer: http://${host}:${port}/  (serving ${ROOT})`));
}
