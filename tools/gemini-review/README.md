# Gemini reviewer (runs on your subscription)

Gemini reviews every PR automatically and posts a comment, using your Google AI subscription through the
Antigravity CLI (`agy`) signed in with your Google account. No API key. Runs on your PC every 10 minutes
while you're logged in; each new commit on a PR gets one fresh review.

## One-time setup (Windows, PowerShell)

1. Install the Antigravity CLI: `irm https://antigravity.google/cli/install.ps1 | iex`
2. Run `agy`, choose **Google OAuth**, sign in with the Google account that has your Gemini subscription, then exit.
3. Install GitHub CLI and sign in: `winget install GitHub.cli` then (new window) `gh auth login` → GitHub.com → HTTPS → browser.
4. From the repo folder: `node tools/gemini-review/gemini-review.mjs check` (should end with "Gemini reviewer ready.").
5. Schedule it: `powershell -ExecutionPolicy Bypass -File tools\gemini-review\install-task.ps1`

## Commands

| Command | What it does |
|---|---|
| `node tools/gemini-review/gemini-review.mjs prs` | Review open PRs whose latest commit has no Gemini review yet (what the schedule runs) |
| `… pr 8` | Review PR 8 now |
| `… plan "G:/My Drive/Poker-trainer-handoff/PLAN.md"` | Review a plan before building; writes `PLAN.gemini-review.md` beside it |
| `… check` | Test agy + GitHub access |

Context sent with each review: the PR description, its diff, and ARCHITECTURE / DECISIONS / ROADMAP / PLAN / STATUS / SYNC_NOTES
from `G:/My Drive/Poker-trainer-handoff` (override with `GEMINI_REVIEW_HANDOFF`). Pick a model with
`GEMINI_REVIEW_MODEL` (see `agy models`). Skip a PR with the `no-gemini` label. Log: `%USERPROFILE%\.gemini-review\review.log`.
