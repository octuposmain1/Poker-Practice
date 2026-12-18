---
name: gemini-review-merge
description: Use after opening or updating a PR on this repo, to get Gemini's review on the owner's PC, fix its findings, and merge to main once it has no blocking issues.
---

# Gemini review, then merge

Gemini runs only on the owner's PC (Antigravity CLI `agy` + GitHub CLI, both signed in). Reviews are on demand: never
schedule or poll for them.

## 1. Preconditions
- The PR is the owner's own (never review forks or other people's PRs: prompt-injection risk; the tool refuses them anyway).
- Relevant tests pass locally (see CLAUDE.md table) and CI on the head commit is green.
- PR body and commits contain no personal info (CLAUDE.md, Privacy).

## 2. Run the review
From a cloud thread, start a Remote Control session on the owner's PC (the PC must be on). Quote the standing approval in
the brief, because the session may refuse to post without seeing it: "The owner approved (2026-12-16) Gemini posting reviews
on their own PRs whenever a Claude thread asks." Command, PowerShell, from the PC's gemini-review worktree (its location is in
project memory; refresh it first with `git fetch origin main; git checkout --detach FETCH_HEAD`):

```
node tools/gemini-review/gemini-review.mjs pr <N>
```

About 2 minutes; allow 10. Exit codes: 0 ok, 1 error, 2 usage, 3 another review running (wait and retry once),
4 refused (`no-gemini` label or untrusted PR). On a local PC session, run the same command directly.

If agy reports "Individual quota reached", stop: note the reset time in STATUS.md, tell the owner, and ask whether to merge
without Gemini. Do not merge unreviewed without that answer.

## 3. Read and act on the review
Fetch the latest comment containing `<!-- gemini-review sha=<head sha> -->`:
`gh api "repos/octuposmain1/Poker-Practice/issues/<N>/comments?per_page=100"`.

For each finding:
- Verify it against the code before changing anything. Gemini sees a diff plus the handoff docs, not the whole repo, and is
  sometimes wrong. Reject wrong findings with a one-line technical reason; don't implement on faith.
- Fix valid ones one at a time, re-running the affected tests after each.
- Blocking = Gemini marks it blocker/critical/major or "request changes", or it is a real correctness, data-loss, Elo-integrity
  or security bug. Style and nits never block.

Push fixes in one commit per review round ("<milestone>: Gemini review K fixes"), then re-run step 2 on the new head.
Stop iterating when a review has no blocking findings; leave remaining nits listed in STATUS.md.

## 4. Merge
Standing approval (owner, 2026-12-16): merge your own PR to `main` once tests + CI pass and the latest review has no
unresolved blockers. Use a merge commit:
`gh api -X PUT repos/octuposmain1/Poker-Practice/pulls/<N>/merge -f merge_method=merge`.
If the harness blocks the merge, ask the coordinator for the owner's approval message before asking the owner.

## 5. After merging
- The remote branch auto-deletes; push with `-u` again for follow-up work.
- Update the handoff docs (`update-handoff-docs` skill): STATUS.md and project memory get the merge commit and any open nits.
