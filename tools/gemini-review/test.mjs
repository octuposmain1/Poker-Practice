// Offline test with stub agy/gh binaries: node tools/gemini-review/test.mjs  (POSIX only)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

if (process.platform === 'win32') { console.log('skip: stubs are POSIX shell scripts'); process.exit(0); }
const here = path.dirname(new URL(import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr-test-'));
const home = path.join(tmp, 'home'); fs.mkdirSync(home);
const handoff = path.join(tmp, 'handoff'); fs.mkdirSync(handoff);
fs.writeFileSync(path.join(handoff, 'PLAN.md'), 'PLAN_DOC_MARKER');
fs.writeFileSync(path.join(handoff, 'ARCHITECTURE.md'), 'ARCH_DOC_MARKER');
const state = path.join(tmp, 'state.json');

// gh stub: serves PRs from state.json, records posted comments.
const ghStub = path.join(tmp, 'gh');
fs.writeFileSync(ghStub, `#!/usr/bin/env node
const fs=require('fs');const st=JSON.parse(fs.readFileSync(${JSON.stringify(state)},'utf8'));
const a=process.argv.slice(2);const p=a[1];const m=a[a.indexOf('--method')+1];
const save=()=>fs.writeFileSync(${JSON.stringify(state)},JSON.stringify(st));
let mm;
if(m==='POST'&&(mm=p.match(/issues\\/(\\d+)\\/comments/))){const b=JSON.parse(fs.readFileSync(0,'utf8'));(st.comments[mm[1]]??=[]).push(b);st.posts++;save();console.log('{}');}
else if((mm=p.match(/issues\\/(\\d+)\\/comments/))){st.commentFetches++;save();console.log(JSON.stringify(st.comments[mm[1]]||[]));}
else if(p.includes('pulls?state=open'))console.log(JSON.stringify(Object.values(st.prs)));
else if((mm=p.match(/pulls\\/(\\d+)$/))){if(a.join(' ').includes('diff'))console.log('diff --git a/x b/x\\n+hello');else console.log(JSON.stringify(st.prs[mm[1]]));}
else if(p==='user')console.log('{"login":"stub"}');
else if(p.split("/").length===3)console.log('{"full_name":"octuposmain1/Poker-Practice","permissions":{"push":true}}');
else {console.error('unhandled '+p);process.exit(1);}
`);
// agy stub: echoes input size, behaviour driven by AGY_MODE.
const agyStub = path.join(tmp, 'agy');
fs.writeFileSync(agyStub, `#!/bin/sh
case "$AGY_MODE" in
  short) printf '{"response":"Gemini reviewer ready."}';;
  raw) printf 'not json at all, a long enough string to pass the length check';;
  *) cp REVIEW_INPUT.md "${tmp}/last_input.md"; printf '{"response":"**Verdict:** APPROVE — stub review long enough to pass."}';;
esac
`);
fs.chmodSync(ghStub, 0o755); fs.chmodSync(agyStub, 0o755);

const pr = (n, assoc, fork = false, labels = []) => ({
  number: n, title: `PR ${n}`, body: 'desc', labels: labels.map(name => ({ name })), author_association: assoc,
  user: { login: 'u' }, base: { ref: 'main' },
  head: { sha: `${n}`.repeat(40).slice(0, 40), ref: 'b', repo: { full_name: fork ? 'evil/Poker-Practice' : 'octuposmain1/Poker-Practice' } },
});
fs.writeFileSync(state, JSON.stringify({
  prs: { 1: pr(1, 'OWNER'), 2: pr(2, 'NONE', true), 3: pr(3, 'OWNER', false, ['no-gemini']) },
  comments: {}, posts: 0, commentFetches: 0,
}));

const run = (args, env = {}) => spawnSync(process.execPath, [path.join(here, 'gemini-review.mjs'), ...args], {
  encoding: 'utf8',
  env: { ...process.env, HOME: home, USERPROFILE: home, GEMINI_REVIEW_AGY: agyStub, GEMINI_REVIEW_GH: ghStub, GEMINI_REVIEW_HANDOFF: handoff, ...env },
});
const st = () => JSON.parse(fs.readFileSync(state, 'utf8'));

// prs: reviews only trusted PR 1, skips fork PR 2 and labelled PR 3 (label checked before fetching comments)
let r = run(['prs']);
assert.equal(r.status, 0, r.stderr);
assert.equal(st().posts, 1); assert.ok(st().comments[1][0].body.includes('gemini-review sha=' + '1'.repeat(40)));
assert.match(r.stderr, /PR #2: .*fork/); assert.match(r.stderr, /PR #3: has no-gemini/);
assert.equal(st().commentFetches, 1);
assert.ok(fs.readFileSync(path.join(tmp, 'last_input.md'), 'utf8').includes('ARCH_DOC_MARKER'));
// dedup by SHA
r = run(['prs']); assert.equal(st().posts, 1);
// forced review of a fork PR is allowed
r = run(['pr', '2']); assert.equal(r.status, 0, r.stderr); assert.equal(st().posts, 2);
// check accepts the short reply
r = run(['check'], { AGY_MODE: 'short' }); assert.equal(r.status, 0, r.stderr + r.stdout); assert.match(r.stdout, /reviewer ready/);
// non-JSON output fails instead of being posted
r = run(['pr', '1'], { AGY_MODE: 'raw' }); assert.equal(r.status, 1); assert.match(r.stderr, /no JSON "response"/); assert.equal(st().posts, 2);
// plan review excludes the plan file itself from the context docs
r = run(['plan', path.join(handoff, 'PLAN.md')]); assert.equal(r.status, 0, r.stderr);
const inp = fs.readFileSync(path.join(tmp, 'last_input.md'), 'utf8');
assert.equal(inp.split('PLAN_DOC_MARKER').length - 1, 1); assert.ok(inp.includes('ARCH_DOC_MARKER'));
assert.ok(fs.existsSync(path.join(handoff, 'PLAN.gemini-review.md')));
// stale lock (dead pid) is reclaimed; live lock skips
const lock = path.join(home, '.gemini-review', 'lock');
fs.writeFileSync(lock, '999999'); r = run(['pr', '1']); assert.equal(r.status, 0, r.stderr); assert.equal(st().posts, 3); assert.ok(!fs.existsSync(lock));
fs.writeFileSync(lock, String(process.pid)); r = run(['pr', '1']); assert.match(r.stderr, /in progress; skipping/); assert.equal(st().posts, 3);
fs.rmSync(lock);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('gemini-review: all tests passed');
