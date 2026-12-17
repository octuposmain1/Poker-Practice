#!/usr/bin/env node
// Gemini reviewer that runs on the owner's PC with their Google AI subscription
// (Antigravity CLI `agy`, signed in with Google). No API key.
//
//   node tools/gemini-review/gemini-review.mjs prs            review every open, trusted PR whose latest commit is unreviewed
//   node tools/gemini-review/gemini-review.mjs pr 8           review one PR now (even if already reviewed);
//                                                             add --allow-untrusted for a fork / non-collaborator PR
//   node tools/gemini-review/gemini-review.mjs plan FILE.md   review a plan; writes FILE.gemini-review.md beside it
//   node tools/gemini-review/gemini-review.mjs check          verify agy + GitHub access
//
// Env (all optional):
//   GEMINI_REVIEW_REPO     owner/name            (default octuposmain1/Poker-Practice)
//   GEMINI_REVIEW_HANDOFF  handoff docs folder   (default G:/My Drive/Poker-trainer-handoff)
//   GEMINI_REVIEW_MODEL    agy --model value     (default gemini-4-carbon-high, the most capable; "default" = agy's own; list with `agy models`)
//   GEMINI_REVIEW_AGY      path to agy           (default "agy")
//   GEMINI_REVIEW_DRY=1    print the review instead of posting it
//   GEMINI_REVIEW_GH       path to gh            (default "gh")
//   GITHUB_TOKEN           used only if gh is not installed

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = process.env.GEMINI_REVIEW_REPO || 'octuposmain1/Poker-Practice';
const HANDOFF = process.env.GEMINI_REVIEW_HANDOFF || 'G:/My Drive/Poker-trainer-handoff';
// Windows drops empty env vars, so agy's own default is chosen with the word "default" (or "auto"), not "".
const MODEL_RAW = (process.env.GEMINI_REVIEW_MODEL || '').trim() || 'gemini-4-carbon-high';
const MODEL = /^(default|auto)$/i.test(MODEL_RAW) ? '' : MODEL_RAW;
const AGY = process.env.GEMINI_REVIEW_AGY || 'agy';
const GH = process.env.GEMINI_REVIEW_GH || 'gh';
const DRY = process.env.GEMINI_REVIEW_DRY === '1';
const TIMEOUT_MIN = Math.max(1, Number(process.env.GEMINI_REVIEW_TIMEOUT_MIN) || 20);
const GH_TIMEOUT_MS = 120_000;
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const CONTEXT_DOCS = ['ARCHITECTURE.md', 'DECISIONS.md', 'ROADMAP.md', 'PLAN.md', 'STATUS.md', 'SYNC_NOTES.md'];
const MAX_DIFF = 600_000;
// Generated data (Daily Cup grade packs) would crowd the code out of the diff: keep one sample file, list the rest.
const GENERATED = /^public\/daily\/\d{4}-\d{2}-\d{2}\.json$/;
function slimDiff(diff) {
  const parts = diff.split(/(?=^diff --git )/m), keep = [], gen = [];
  let sample = '';
  for (const p of parts) { const m = /^diff --git a\/(\S+)/.exec(p); if (m && GENERATED.test(m[1])) { if (!gen.length) sample = p; gen.push(m[1]); } else keep.push(p); }
  if (gen.length < 2) return diff;
  return keep.join('') + sample + `\n[${gen.length - 1} more generated files like the one above left out: ${gen.slice(1).join(', ')}]\n`;
}
const MAX_DOC = 40_000;
const MAX_COMMENT = 60_000;
const MARKER = 'gemini-review';
const STATE_DIR = path.join(os.homedir(), '.gemini-review');
const LOG = path.join(STATE_DIR, 'review.log');

fs.mkdirSync(STATE_DIR, { recursive: true });
const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.join(' ')}`;
  console.error(line);
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
};
const isWin = process.platform === 'win32';

// Run a binary directly, never through a shell (no quoting/metacharacter issues). .cmd/.bat shims would
// need cmd.exe, so they are refused; point GEMINI_REVIEW_AGY / GEMINI_REVIEW_GH at the .exe instead.
function run(cmd, args, opts = {}) {
  if (/\.m?js$/i.test(cmd)) { args = [cmd, ...args]; cmd = process.execPath; } // Node script (used by test.mjs)
  if (/\.(cmd|bat|ps1)$/i.test(cmd)) throw new Error(`${cmd} is a shell shim; set the path to the .exe instead`);
  return spawnSync(cmd, args, {
    encoding: 'utf8', maxBuffer: 64 << 20, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts,
  });
}
// ---------- GitHub ----------
// Uses the GitHub CLI (`gh api`, which handles its own login); falls back to GITHUB_TOKEN if gh is not installed.
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
async function gh(pathname, { method = 'GET', body, accept = 'application/vnd.github+json' } = {}) {
  const json = accept.includes('json');
  let r;
  {
    const args = ['api', pathname, '--method', method, '-H', `Accept: ${accept}`];
    if (body) args.push('--input', '-');
    r = run(GH, args, { stdio: ['pipe', 'pipe', 'pipe'], input: body ? JSON.stringify(body) : undefined, timeout: GH_TIMEOUT_MS });
    if (r.error?.code === 'ETIMEDOUT') throw new Error(`gh api ${method} ${pathname} timed out`);
  }
  if (r.error && r.error.code !== 'ENOENT') throw new Error(`could not run gh: ${r.error.message}`);
  if (!r.error) {
    if (r.status !== 0) throw new Error(`gh api ${method} ${pathname} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    return json ? JSON.parse(r.stdout || 'null') : r.stdout;
  }
  if (!token) throw new Error('GitHub CLI not found. Install it and run `gh auth login`, or set GITHUB_TOKEN.');
  const res = await fetch(`https://api.github.com/${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gemini-review-script',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(GH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${pathname} -> ${res.status} ${(await res.text()).slice(0, 300)}`);
  return json ? res.json() : res.text();
}
async function ghAll(pathname) {
  const out = [];
  for (let page = 1; ; page++) {
    const sep = pathname.includes('?') ? '&' : '?';
    const batch = await gh(`${pathname}${sep}per_page=100&page=${page}`);
    out.push(...batch);
    if (batch.length < 100) return out;
  }
}

// ---------- Gemini (agy) ----------
function askGemini(promptText, minLen = 40) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-review-'));
  try {
    fs.writeFileSync(path.join(work, 'REVIEW_INPUT.md'), promptText);
    const instruction =
      'Read the file REVIEW_INPUT.md in the current directory in full and do exactly what it asks. ' +
      'Do not modify any files and do not run commands. Reply with the review only.';
    // Headless agy soft-denies tool calls that need approval (shell commands, writes), but it can still
    // READ files, so text injected into a diff could make it quote local files into the public comment.
    // That is why untrusted PRs are never reviewed without --allow-untrusted.
    const args = ['-p', instruction, '--output-format', 'json', '--print-timeout', `${TIMEOUT_MIN}m`];
    if (MODEL) args.push('--model', MODEL);
    const r = run(AGY, args, { cwd: work, timeout: (TIMEOUT_MIN + 2) * 60_000 });
    if (r.error) throw new Error(`could not run agy: ${r.error.message}`);
    if (r.stderr?.trim()) log('agy stderr:', r.stderr.trim().slice(0, 2000));
    if (r.status !== 0) throw new Error(`agy exited ${r.status}`);
    const out = (r.stdout || '').trim();
    let text;
    try { text = JSON.parse(out).response; } catch {}
    if (typeof text !== 'string') throw new Error(`unexpected agy output (no JSON "response"): ${out.slice(0, 300)}`);
    text = text.trim();
    if (text.length < minLen) throw new Error(`agy returned no usable review: ${JSON.stringify(text)}`);
    return text;
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}

// ---------- prompt ----------
function readDocs(exclude = '') {
  const parts = [];
  const skip = exclude ? path.resolve(exclude).toLowerCase() : '';
  for (const name of CONTEXT_DOCS) {
    const p = path.join(HANDOFF, name);
    if (skip && path.resolve(p).toLowerCase() === skip) continue;
    try {
      let t = fs.readFileSync(p, 'utf8');
      if (t.length > MAX_DOC) t = t.slice(0, MAX_DOC) + '\n…[truncated]';
      parts.push(`### ${name}\n\n${t}`);
    } catch {}
  }
  return parts.length ? parts.join('\n\n') : '(no handoff docs found)';
}

const ROLE = `You are Gemini, the independent reviewer for the Poker-Practice project (a browser poker trainer: vanilla JS app in public/, CFR solvers, a Rust/WASM solver, grading of player decisions by EV loss).
Claude is the architect and builder. Your job is to catch what Claude missed. Be concrete and skeptical; do not praise.
Focus on, in order: correctness bugs (poker rules, EV/solver math, state handling, edge cases), divergence from the plan/architecture/decisions docs, missing or weak tests, performance regressions, and maintainability. Skip pure style nits.`;

// A code fence longer than any backtick run inside the text, so the diff can't close it early.
const fence = t => '`'.repeat(Math.max(3, ...[...t.matchAll(/`+/g)].map(m => m[0].length + 1)));

function prPrompt(pr, diff, docs) {
  return `${ROLE}

Review pull request #${pr.number} "${pr.title}" (${pr.head.ref} -> ${pr.base.ref}, head ${pr.head.sha.slice(0, 7)}).

Respond in GitHub Markdown with exactly these sections:
**Verdict:** one of APPROVE / APPROVE WITH NITS / REQUEST CHANGES, plus one sentence why.
**Findings:** numbered list, most severe first. Each: [blocker|major|minor] \`path:line\` — what is wrong, why it matters, the fix. Write "None." if none.
**Plan alignment:** does the change match the plan docs? List any gaps.
**Tests:** what is untested that should be.
Keep it under 900 words.

## PR description
${pr.body || '(none)'}

## Diff
${fence(diff)}diff
${diff}
${fence(diff)}

## Project docs (plan, architecture, decisions)
${docs}
`;
}

function planPrompt(file, text, docs) {
  return `${ROLE}

Review this plan BEFORE it is built: ${path.basename(file)}.
Respond in Markdown with: **Verdict** (GO / GO WITH CHANGES / RETHINK + one sentence), **Risks** (numbered, most severe first), **Missing** (what the plan leaves unspecified that the builder will have to guess), **Suggested changes** (concrete edits). Under 900 words.

## Plan under review
${text}

## Other project docs
${docs}
`;
}

// ---------- commands ----------
class Busy extends Error {}
class Refused extends Error {}
async function reviewPR(n, { force = false, allowUntrustedSha = '' } = {}) {
  const pr = await gh(`repos/${REPO}/pulls/${n}`);
  const sha = pr.head.sha;
  const tag = `<!-- ${MARKER} sha=${sha} -->`;
  const refuse = msg => { if (force) throw new Refused(`PR #${n}: ${msg}`); log(`PR #${n}: ${msg}`); return false; };
  if ((pr.labels || []).some(l => l.name === 'no-gemini')) return refuse('has no-gemini label, skipped');
  const sameRepo = pr.head.repo?.full_name?.toLowerCase() === REPO.toLowerCase();
  const trusted = sameRepo && TRUSTED.has(pr.author_association);
  if (!trusted && allowUntrustedSha && !sha.startsWith(allowUntrustedSha.toLowerCase())) {
    return refuse(`head is now ${sha.slice(0, 12)}, not the ${allowUntrustedSha} you approved; read the new commits first`);
  }
  if (!trusted && !allowUntrustedSha) {
    return refuse(`from ${pr.user?.login} (${pr.author_association}, ${sameRepo ? 'same repo' : 'fork'}), not reviewed; ` +
        `untrusted PR text could steer Gemini into quoting local files. After reading the PR, run "pr ${n} --allow-untrusted=${sha.slice(0, 12)}".`);
  }
  if (!force) {
    const comments = await ghAll(`repos/${REPO}/issues/${n}/comments`);
    if (comments.some(c => TRUSTED.has(c.author_association) && c.body?.includes(tag))) return false;
  }
  log(`reviewing PR #${n} @ ${sha.slice(0, 7)}`);
  // Diff pinned to the exact SHAs we tag the comment with (a push mid-run can't mislabel it).
  let diff = await gh(`repos/${REPO}/compare/${pr.base.sha}...${sha}`, { accept: 'application/vnd.github.diff' });
  diff = slimDiff(diff);
  if (diff.length > MAX_DIFF) diff = diff.slice(0, MAX_DIFF) + '\n…[diff truncated]';
  let review = askGemini(prPrompt(pr, diff, readDocs()));
  if (review.length > MAX_COMMENT) review = review.slice(0, MAX_COMMENT) + '\n…[truncated]';
  const body = `${tag}\n## 🔷 Gemini review — \`${sha.slice(0, 7)}\`\n\n${review}\n\n---\n_Automated review by Gemini (owner's subscription, run locally via tools/gemini-review). Add the \`no-gemini\` label to skip._`;
  if (DRY) { console.log(body); return true; }
  await gh(`repos/${REPO}/issues/${n}/comments`, { method: 'POST', body: { body } });
  log(`posted review on PR #${n}`);
  return true;
}

async function reviewOpenPRs() {
  const prs = await ghAll(`repos/${REPO}/pulls?state=open`);
  let done = 0, failed = 0;
  for (const pr of prs) {
    try { if (await reviewPR(pr.number)) done++; }
    catch (e) { failed++; log(`PR #${pr.number} failed: ${e.message}`); }
  }
  log(`checked ${prs.length} open PR(s), reviewed ${done}, failed ${failed}`);
  if (failed) throw new Error(`${failed} PR review(s) failed`);
}

function reviewPlan(file) {
  const abs = path.resolve(file);
  const text = fs.readFileSync(abs, 'utf8');
  const out = abs.replace(/(\.md)?$/i, '.gemini-review.md');
  const review = askGemini(planPrompt(abs, text, readDocs(abs)));
  fs.writeFileSync(out, `# Gemini review of ${path.basename(abs)}\n_${new Date().toISOString()}_\n\n${review}\n`);
  log(`wrote ${out}`);
  console.log(out);
}

async function check() {
  const v = run(AGY, ['--version']);
  console.log('model:', MODEL || '(agy default)');
  console.log('agy:', v.status === 0 ? (v.stdout || v.stderr).trim() : `NOT FOUND (${(v.stderr || v.error?.message || '').trim()})`);
  let modelOk = true;
  if (v.status === 0 && MODEL) {
    const m = run(AGY, ['models']);
    if (m.status !== 0) {
      modelOk = false; console.log(`model: could not list (${(m.stderr || m.error?.message || '').trim().slice(0, 300)})`);
    } else if (!(m.stdout || '').split(/\r?\n/).map(l => l.trim().split(/\s+/)[0]).includes(MODEL)) {
      modelOk = false; console.log(`model: NOT LISTED by \`agy models\` (${MODEL})`);
    }
    if (!modelOk) process.exitCode = 1;
  }
  const me = await gh('user');
  console.log('GitHub:', me.login);
  const repo = await gh(`repos/${REPO}`);
  console.log('Repo:', repo.full_name, '(push access:', !!repo.permissions?.push, ')');
  console.log('Handoff docs:', CONTEXT_DOCS.filter(d => fs.existsSync(path.join(HANDOFF, d))).join(', ') || 'none found at ' + HANDOFF);
  if (modelOk) console.log('Gemini says:', askGemini('Reply with exactly: Gemini reviewer ready.', 1).slice(0, 200));
}

// Single-instance lock so runs never overlap. The lock is created atomically with its pid already in it
// (write temp file, then hard-link it into place), and a lock whose process is gone is reclaimed.
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
// pid in a lock file: null if the file is gone, NaN if unreadable/corrupt (treated as dead).
const readPid = f => { try { return Number(fs.readFileSync(f, 'utf8').trim()); } catch (e) { return e.code === 'ENOENT' ? null : NaN; } };
function withLock(fn) {
  const lock = path.join(STATE_DIR, 'lock');
  const mine = path.join(STATE_DIR, `lock.${process.pid}`);
  fs.writeFileSync(mine, String(process.pid));
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.linkSync(mine, lock);
        return Promise.resolve().then(fn).finally(() => { try { if (readPid(lock) === process.pid) fs.rmSync(lock, { force: true, maxRetries: 3 }); } catch {} });
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      const pid = readPid(lock);
      if (pid === null) continue;
      if (alive(pid)) throw new Busy(`another review (pid ${pid}) is running; try again when it finishes`);
      // Stale lock. Only one process may reclaim at a time (atomic reclaim file); under it, re-check that
      // the lock still holds the same dead pid before removing it, so a live lock is never touched.
      const reclaim = lock + '.reclaim';
      try { fs.linkSync(mine, reclaim); } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const rp = readPid(reclaim);
        if (rp === null) continue;
        if (!alive(rp)) { try { fs.unlinkSync(reclaim); } catch {} continue; }
        throw new Busy('another run is reclaiming the lock');
      }
      try { const now = readPid(lock); if (now !== null && !alive(now)) fs.unlinkSync(lock); } catch {} finally { try { fs.unlinkSync(reclaim); } catch {} }
    }
    throw new Busy('could not take the lock');
  } finally {
    try { fs.rmSync(mine, { force: true, maxRetries: 3 }); } catch {}
  }
}

const USAGE = 'usage: gemini-review.mjs prs | pr <number> [--allow-untrusted=<sha>] | plan <file.md> | check';
const usage = (msg, code = 2) => { console.error((msg ? msg + '\n' : '') + USAGE); process.exit(code); };
const argv = process.argv.slice(2);
const flags = argv.filter(a => a.startsWith('-'));
const pos = argv.filter(a => !a.startsWith('-'));
const [cmd, arg] = pos;
if (flags.length && flags.every(f => f === '-h' || f === '--help') && pos.length === 0) usage('', 0);
let allowUntrustedSha = '';
for (const f of flags) {
  const m = cmd === 'pr' && f.match(/^--allow-untrusted=([0-9a-f]{7,40})$/i);
  if (m) allowUntrustedSha = m[1]; else usage(`unknown option ${f}`);
}
const nargs = { prs: 1, check: 1, pr: 2, plan: 2 }[cmd];
if (!nargs) usage(cmd ? `unknown command "${cmd}"` : '');
if (pos.length !== nargs) usage();
if (cmd === 'pr' && !/^[1-9]\d*$/.test(arg)) usage(`bad PR number "${arg}"`);
const main = {
  prs: () => withLock(reviewOpenPRs),
  pr: () => withLock(() => reviewPR(Number(arg), { force: true, allowUntrustedSha })),
  plan: () => withLock(() => reviewPlan(arg)),
  check,
}[cmd];
Promise.resolve().then(main).catch(e => {
  const [label, code] = e instanceof Busy ? ['BUSY', 3] : e instanceof Refused ? ['REFUSED', 4] : ['ERROR', 1];
  log(label, e.message);
  process.exit(code);
});
