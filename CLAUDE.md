# CLAUDE.md

Calculated: a poker decision trainer. Static browser app in `public/` (vanilla JS, no build step, no npm for the app).
Engine, CFR solvers and the Rust→WASM solver all run in the browser. `README.md` has deploy and coach details.

## Run

- `node server.js` → http://127.0.0.1:8080 (Node 18+, sends COOP/COEP so the multi-threaded WASM solver works). `PORT`/`HOST` override.
- Playwright smoke: `PORT=8090 node server.js` in the background, then drive it with `require('playwright')`.
- Accounts/Pro API is a separate Cloudflare Worker in `api/` (D1, Stripe, coach). `cd api && npm install && npm test`
  (runs `tests/t_api.mjs` with local wrangler dev). It is deployed by hand (`api/README.md`); the app keeps accounts off
  until `<meta name="pt-api">` is set.

## Tests

Plain Node scripts, run from the repo root: `node tests/<name>.js`. Each prints PASS/FAIL per check and exits 1 on any failure.
Run only what the change touches, then the fast core set before a PR:

| Area changed | Run |
|---|---|
| any engine/grading code (core, game, evaluate, strategy, solvers) | `t_sanity` (also runs t_runs, t_post, t_stress), `t_fixes`, `t_rake`, `t_handoff`, `t_daily` |
| storage, worker, coach, page | `t_phase2` |
| Elo / ladder / pools / daily / cloud sync | `t_elo`, `t_ladder`, `t_pools`, `t_daily`, `t_cloud` |
| solvers | `t_cfr`, `t_street`; `t_wasm` after touching `solver-wasm/` |
| bots vs. Table grade | `t_table` (`node tests/t_table.js 5` for the overbet rule) |
| `api/` | `cd api && npm test` |
| `tools/gemini-review/` | `node tools/gemini-review/test.mjs` |

- **Any change that moves a grade** requires rebuilding the Daily Cup packs, or `t_daily` fails:
  `rm public/daily/*.json && node tools/build_daily.js` (~2 min). Packs cover 92 days; extend before they run out with
  `node tools/build_daily.js --from <day after last pack> --days 92`.
- Slow suites (`t_accuracy` ~2h, `t_wasm`, `t_table 2`, `t_reroot` ~4 min) belong on the owner's PC, not the cloud container
  or the device-folder VM (too slow, kills background jobs). `t_accuracy` sections can run alone: `node tests/t_accuracy.js 1,2,3`.
- Known in the cloud container: `t_cfr` fails 2 timing checks (<5 ms solve), `t_street` has 2 failures that are also on main.
  Re-check against `main` before blaming your change.
- WASM bundles in `public/pkg-st`, `public/pkg-mt` are committed; rebuild only when `solver-wasm/` changes (README).

## Grading and accuracy rules

- Every hero decision is graded by EV lost vs. the best option, in bb. `verdictOf(loss, potBB)` in `public/js/app.js`:
  Best ≤ max(0.05, 1% pot) · Inaccuracy ≤ max(0.5, 4% pot) · Mistake ≤ max(2, 12% pot) · else Blunder. Don't change these
  thresholds casually: Elo, ladder gates, Daily Cup points and leak reports all read verdicts.
- Engine units are bb (chips = 100/bb). The chips display (`S.unit`) is presentation only.
- Grade sources: quick grade (leaf models), background deep grade (exact turn solve / deep river, can re-root), vs. Table
  grade (`table_br.js`, best response to the actual bots), push/fold and preflop tables. Rake is part of payoffs (app default 0%).
- Accuracy against exact solves is measured in `docs/accuracy/README.md`. Known weak spots: flop and quick turn grades,
  multiway equity biased low, river range drift, ICM preflop lookahead. A change that claims better accuracy must show
  `t_accuracy` numbers (sections that matter) before and after.
- Elo is uncheatable by design: append-only ledger keyed `handId:decIdx`; deletes, drills, retries and replays never change it,
  only regrades overwrite an entry. Keep it that way.
- The preflop solver (`tools/preflop_solver`, 4B–4C-2b) is paused under ADR-010; don't resume it without a decision.

## Privacy: this repo is PUBLIC

Never commit or post personal info: real names, email addresses, local user paths (`C:\Users\<name>`, home dirs), machine
names, cloud-drive paths. That covers code, docs, test logs, commit messages, PR bodies and review comments. Scrub stack
traces to repo-relative paths. Commit as `octuposmain1` with the GitHub noreply email. API keys live only in Worker secrets.

## Reviews and merging

- Gemini reviews PRs on demand via `tools/gemini-review` on the owner's PC (see its README); it posts a PR comment tagged
  `<!-- gemini-review sha=... -->`. Use the `gemini-review-merge` skill for the full review → fix → merge loop.
- Standing approval: a thread may merge its own PR into `main` once tests and CI pass and the latest Gemini review has no
  unresolved blocking issues.
- Planning docs (ARCHITECTURE, DECISIONS/ADRs, ROADMAP, PLAN, STATUS, SYNC_NOTES) live in the owner's Drive handoff folder,
  not in the repo. Claude is architect + builder and writes them; use the `update-handoff-docs` skill.

## Working style

- Make judgment calls on technical gaps yourself and note them in STATUS.md; ask the owner only for product-goal changes or
  irreversible steps.
- A UI restyle may be in flight on another branch touching `index.html`, `views.js`, `app.js` rendering: check open PRs first.
- Before claiming done, run the checks and quote the counts (see the `verification-before-completion` skill).
