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
| `… pr 8` | Review PR 8 now |
| `… plan "G:/My Drive/Poker-trainer-handoff/PLAN.md"` | Review a plan before building; writes `PLAN.gemini-review.md` beside it |
| `… check` | Test agy + GitHub access |

Context sent with each review: the PR description, its diff, and ARCHITECTURE / DECISIONS / ROADMAP / PLAN / STATUS / SYNC_NOTES
from `G:/My Drive/Poker-trainer-handoff` (override with `GEMINI_REVIEW_HANDOFF`). Pick a model with
`GEMINI_REVIEW_MODEL` (see `agy models`). Skip a PR with the `no-gemini` label. In agy's default permission mode, a headless run refuses any tool call that needs approval (shell commands, file writes), so Gemini can read the review input but can't act on instructions hidden in a diff. Keep agy out of auto-approve modes on this PC. Log: `%USERPROFILE%\.gemini-review\review.log`.
