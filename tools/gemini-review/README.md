# Gemini reviewer (runs on your subscription)

Gemini reviews a PR and posts the review as a PR comment, using your Google AI subscription through the
Antigravity CLI (`agy`) signed in with your Google account. No API key. Runs on demand on your PC: Claude
threads run `pr <N>` (via Remote Control) after opening or updating a PR, and `plan <file>` before building.

## One-time setup (Windows, PowerShell)

1. Install the Antigravity CLI: `irm https://antigravity.google/cli/install.ps1 | iex`
2. Run `agy`, choose **Google OAuth**, sign in with the Google account that has your Gemini subscription, then exit.
3. Install GitHub CLI and sign in: `winget install GitHub.cli` then (new window) `gh auth login` → GitHub.com → HTTPS → browser.
4. If `agy` or `gh` aren't on PATH, add them: `$env:Path="C:\Program Files\GitHub CLI;$env:USERPROFILE\.gemini\bin;$env:Path"`
5. From the repo folder: `node tools/gemini-review/gemini-review.mjs check` (should end with "Gemini reviewer ready.").

## Commands

| Command | What it does |
|---|---|
| `node tools/gemini-review/gemini-review.mjs prs` | Review open PRs (yours/collaborators', not forks) whose latest commit has no Gemini review yet |
| `… pr 8` | Review PR 8 now. PRs from forks or non-collaborators are refused unless you add `--allow-untrusted=<head sha>` after reading it |
| `… plan "G:/My Drive/Poker-trainer-handoff/PLAN.md"` | Review a plan before building; writes `PLAN.gemini-review.md` beside it |
| `… check` | Test agy + GitHub access |

Context sent with each review: the PR description, its diff, and ARCHITECTURE / DECISIONS / ROADMAP / PLAN / STATUS / SYNC_NOTES
from `G:/My Drive/Poker-trainer-handoff` (override with `GEMINI_REVIEW_HANDOFF`). The review uses Gemini 4 Carbon (High), the most capable model agy offers; change it with
`GEMINI_REVIEW_MODEL` (see `agy models`; set it to `default` for agy's own; `check` verifies agy lists it). `GEMINI_REVIEW_AGY`/`GEMINI_REVIEW_GH` must point at real executables (.exe), not .cmd/.ps1 shims. Skip a PR with the `no-gemini` label. **Security:** a headless agy run refuses tool calls that need approval (shell commands, file writes), but it can
still read files, so instructions hidden in someone else's PR could make Gemini quote local files into the public
comment. That's why only your own/collaborators' PRs are reviewed unless you pass `--allow-untrusted=<sha>` after reading
the PR at that commit (a newer push is refused). Keep agy out of auto-approve modes on this PC. Log: `%USERPROFILE%\.gemini-review\review.log`.

Exit codes: 0 ok, 1 error (incl. any failed PR in `prs`), 2 bad command or option, 3 another review is already running, 4 `pr N` refused (no-gemini label or untrusted PR). Tests: `node tools/gemini-review/test.mjs`.
