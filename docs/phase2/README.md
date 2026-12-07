# Phase 2: standalone hosting, storage, coach and worker

Commands:

```
node tests/t_phase2.js            # 79 checks: server, storage, worker, coach, page
node tests/t_sanity.js public all  # the Phase 1 sweep, unchanged
```

**Results: Phase 2 79 passed, 0 failed. Phase 1 sweep still 108 passed, 0 failed.**

The full outputs are in [t_phase2.txt](t_phase2.txt) and [sanity_after_phase2.txt](sanity_after_phase2.txt).

## Running and hosting

- **Local:** `node server.js`, then open http://127.0.0.1:8080. It has no dependencies. `PORT` and `HOST` override the address.
- **Cloudflare Pages / Netlify:** publish `public/`. The headers come from `public/_headers`.
- **Vercel:** `vercel.json` sets `outputDirectory: public` and the headers.

Every route gets these headers, 404s included:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `Cross-Origin-Resource-Policy: same-origin`
- `X-Content-Type-Options: nosniff`

`.wasm` files are served as `application/wasm`.

The page loads nothing from another origin. The Google Fonts links are gone, and the body font is `Archivo` (when installed), then the system UI font. Self-hosting Archivo needs the font files downloaded into `public/`. That was not done, because it needs your go-ahead to download.

## What changed

| Area | Before | After |
|---|---|---|
| Hand history | localStorage, newest 300 (100 when full), warning at 250 | IndexedDB `pdt-db` v1, newest 3,000, warning only near 3,000 |
| Old history | — | Migrated on first load, checked, then renamed to `pdt-history-migrated` / `pdt-runs-migrated` |
| No IndexedDB | — | localStorage exactly as before (300 cap and 250 warning included) |
| Claude account sync | `window.claude.use('db')` | Unchanged, still feature-detected |
| Download backup | Only inside Claude (`downloads` capability) | Claude capability when present, else `Blob` + `<a download>` + `revokeObjectURL`; Copy backup kept |
| AI coach | Claude only | Claude, your own proxy, or an OpenAI-compatible API (Settings → AI coach) |
| Engine | `PT.evaluate` on the page after a 30 ms paint delay | Web Worker; main-thread fallback |
| Status | "Reading the spot…" | "Solving…"; badge under the grade (`Lookahead · 7 ms`) |
| Settings | — | Runtime line: cross-origin isolation, where the engine runs, where history lives |

### Storage (`public/js/storage.js`, global `PDS`)

- **Stores:**
  - `hands`: key `id`; indexes `t`, `run`, `mode`, `star`.
  - `runs`: key `id`; index `t`.
  - `meta`: schema version and migration record.
- **Star index:** IndexedDB cannot index booleans. A starred hand is therefore stored with `_s: 1`, and the `star` index reads that field. `_s` is removed again when hands load.
- **Migration:**
  - Reads localStorage and merges each record into the database. The newer record wins (`max(t, ed)`). For runs, the copy with more hands played, or finished, wins.
  - Checks that every id is present.
  - Only then removes the old keys and writes the renamed copies. Removing first matters because a nearly full localStorage has no room for a second copy.
  - A failed check leaves localStorage untouched, and the app stays on it.
- **Writes:**
  - Changes are batched into one transaction per tick.
  - `storeHands()` and `storeRuns()` call `PDS.sync()`. It deletes what this tab knows about and the list no longer has, and adds new ids. Edits in place go through `dbSet()` → `PDS.put()`.
  - A second tab's hands are never deleted by the first tab's sync.
- **Startup:**
  - Before the first migration, the lists start from localStorage, as before.
  - After it, they start empty and fill from IndexedDB.
  - Changes made while loading win, and deletes still in their undo window stay deleted.
- **Fallbacks:** without IndexedDB, or when it fails to open, the app uses localStorage. After a migration, the renamed copy is the fallback source.

### Coach (`public/js/coach.js`, global `COACH`; `examples/coach-proxy.js`)

- **Automatic** (the default) picks, in this order:
  1. Claude, when the page runs inside claude.ai.
  2. An OpenAI-compatible API, when its base URL and model are filled in.
  3. A proxy URL you typed. The default `/api/coach` is used only when "My coach proxy" is chosen, because static hosts have no such endpoint.
- **Proxy:** `POST { prompt, level }`. The answer can be server-sent events (`data: {"text":"…"}` … `data: [DONE]`), `text/plain` chunks, or JSON `{ text }`.
  - `node server.js` mounts the example proxy at `/api/coach` when `COACH_BASE_URL` and `COACH_MODEL` are set (`COACH_API_KEY` is optional). That keeps it on the same origin, with no CORS setup and the key on the server.
- **OpenAI-compatible:** `POST <base>/chat/completions` with `stream: true`, and `Authorization: Bearer <key>` when a key is set. The browser calls the API directly, so the API must allow this origin (CORS). Settings says so.
- **Key storage:** the key lives in sessionStorage. "Remember the key on this device" moves it to localStorage, and un-ticking moves it back. It is never written into the saved settings, and none is in the source (test 5 checks).
- **Error codes:**
  - `auth` (401/403)
  - `rate_limited` (429)
  - `network` (often CORS)
  - `http`
  - `bad_response`
  - `unconfigured`
  - `not_granted` (Claude)

  Each maps to its own message under the coach button.
- **Unconfigured:** a muted hint with an "Open Settings" link.

### Worker (`public/js/worker.js`, `public/js/solver.js`, global `SOLVER`)

- The worker loads `core`, `eqdata`, `strategy`, `game` and `evaluate` with `importScripts`. None of them touch the DOM.
- **Returned evaluation:** the worker sends the evaluation back without its closures (`E.ctx`). It keeps the newest one so a custom raise size can be added later (`custom` request). `PT.grade()` works on the returned object as it is.
- **Cancellation:**
  - Every request has an id. `SOLVER.cancel()` runs on a new hand, a tab switch, a pause or a replay, and every pending promise settles with `StaleError`.
  - The page also checks that the hand and decision are unchanged before using an answer.
  - Of several evaluate requests waiting at once, only the newest runs.
- **Fallbacks:** the engine runs on the page when:
  - no `Worker` exists;
  - the constructor throws (e.g. `file://`);
  - the worker never says ready (10 s);
  - the worker crashes.

  A single failed request is redone on the page, and the worker keeps running.
- **Determinism:** postflop evaluation samples runouts with the engine's RNG, so two evaluations of the same spot differ by a few hundredths of a big blind, even on one thread. The tests seed both sides, and the worker's answers are then identical to the main thread's on all four streets (24/24 spots).

## Browser check (built-in browser, `node server.js`)

- `crossOriginIsolated` is true and `SharedArrayBuffer` is available.
- The engine runs in the worker: 38 ms ready, 7–38 ms per decision. There were no console errors.
- **Grade panel:** the badge reads "Lookahead · 38 ms". Custom sizes (53bb, 39.1bb) showed "Solving…" and were graded through the worker.
- **Migration:** 353 hands (about 1 MB) put in localStorage moved to IndexedDB on reload.
  - The starred hand was in the `star` index.
  - The keys were renamed and the marker set.
  - History showed no 250-hand warning.
- **Persistence:** deleting 350 of them persisted across a reload. A new hand was saved to IndexedDB.
- **Download:** "Download backup" builds `poker-trainer-backup-2026-12-06.json` (`application/json`) and revokes the URL afterwards. The click was intercepted, so no file was actually saved.
- **Settings:** shows the coach fields and "Runtime: cross-origin isolated · engine in a Web Worker · history in IndexedDB".
