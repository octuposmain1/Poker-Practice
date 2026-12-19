---
name: update-handoff-docs
description: Use when a milestone is planned, built, reviewed or merged, to update the planning docs (STATUS, PLAN, DECISIONS, ARCHITECTURE, ROADMAP, SYNC_NOTES) in the owner's Drive handoff folder.
---

# Update the Drive handoff docs

The planning docs live in the owner's Google Drive handoff folder, never in this public repo. Its path is the default
`HANDOFF` in `tools/gemini-review/gemini-review.mjs` and is also in project memory. Don't copy that path into any committed file.

## Which file holds what
| File | Content | Who edits |
|---|---|---|
| `ROADMAP.md` | Waves and milestones, big picture | Claude, only when the owner changes direction |
| `ARCHITECTURE.md` | Modules, data flow, storage keys | Claude, when structure changes |
| `DECISIONS.md` | ADRs (ADR-NNN: context, decision, consequences) | Claude, append a new ADR per real design decision; never rewrite old ones, mark them superseded |
| `PLAN.md` | Active milestone: goal, target files, acceptance criteria | Claude, before building |
| `STATUS.md` | Current state: PR, what shipped, review rounds, test counts, open issues, maintenance | Claude, after each build / review / merge |
| `SYNC_NOTES.md` | Plan-vs-code mismatches and judgment calls | Claude, overwrite per milestone |
| `LATEST_DIFF.txt` | Optional: `git diff main...HEAD` for a reviewer | regenerate when useful |

Gemini's reviewer reads ARCHITECTURE, DECISIONS, ROADMAP, PLAN, STATUS and SYNC_NOTES with every PR, so keep them current
and short: stale docs produce wrong review findings. `REVIEW_REQUEST.md` and the pasted-review workflow are retired.

## How to write them
- **Local session on the owner's PC:** edit the files directly.
- **Cloud thread with folder access:** use device folder tools on the approved Drive folder. Write with `device_bash`
  (python read-modify-write or a heredoc) or stage + `device_commit_files`. Drive has silently reverted writes before:
  after writing, re-list the folder (`device_list_dir`) and confirm sizes/mtimes changed, re-read once if in doubt.
- **No device access:** write the updated files to the project's shared files folder under `handoff/` and say so; sync later.
- Always read the current file first: other threads write these too, and the last write wins.

## Content rules
- STATUS.md heading: `# STATUS: <milestone> (PR #N)`, then State, What shipped, Review fixes per round, Tests (counts per
  suite, known failures), Maintenance.
- Record autonomous judgment calls in SYNC_NOTES.md or the relevant ADR, with one line of reasoning.
- Same privacy rule as the repo when content may be pasted into PRs: no names, emails, local paths.
- Also save lasting facts (merge commit, new decisions) to project memory.
