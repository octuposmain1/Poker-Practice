# Calculated: poker decision trainer (standalone)

A static web app: everything it serves is in `public/`. The engine, the CFR solvers and the WebAssembly solver run
in the browser. Nothing is loaded from another origin.

## Local development

```
node server.js
```

Then open http://127.0.0.1:8080. Needs Node 18 or later and nothing else (no `npm install`). `PORT` and `HOST` change
the address. The server sends the same cross-origin isolation headers as the hosting configs below, so the
multi-threaded solver runs locally too.

Tests (Node, from the project root):

```
node tests/t_sanity.js     # engine sweep (also runs t_runs, t_post, t_stress and the assertion suites)
node tests/t_phase2.js     # server, storage, worker, coach, page
node tests/t_cfr.js        # river and push/fold solvers, preflop table
node tests/t_street.js     # flop and turn solver
node tests/t_wasm.js       # WebAssembly solver against the JS solvers
node tests/t_deep.js       # the background deep grade: exact turn solve, deep river, deep worker and client
node tests/t_fixes.js      # equivalent all-ins, the exact preflop table, the vs. Table equity
node tests/t_rake.js       # cash-game rake: settlement, the solvers' payoffs, the lookahead, the setting
node tests/t_handoff.js    # the river's ranges from the exact turn solve: lines, applying them, the deep worker
node tests/t_table.js      # the vs. Table grade: the best response to the bots, checked by playing the hands out
node tests/t_reroot.js     # when a river grade re-roots, and when a quick grade is marked provisional (4 minutes)
node tests/t_accuracy.js   # accuracy against exact values (about an hour; see docs/accuracy)
```

Section 9 of `t_accuracy.js` measures the flop grades against exact flop solves from `tools/flop_ref`, a
developer-only tool built on postflop-solver (AGPL-3.0). It is never part of the app; see
[tools/flop_ref/README.md](tools/flop_ref/README.md). Without it built, the section is skipped. It needs about 11 GB of
memory and 5 minutes per spot.

Each prints PASS or FAIL per check and exits with code 1 on any failure. `docs/phase1` to `docs/phase5` hold the
results of each phase, and `docs/accuracy` how close the grades are to exact values.

## Deploying

Publish the `public/` folder as it is: there is no build step, and the WebAssembly bundles (`public/pkg-st`,
`public/pkg-mt`) are committed.

- **Cloudflare Pages (recommended):** push the repository to GitHub. In the Cloudflare dashboard, create a Pages
  project, connect it to the repository and set: production branch `main`, framework preset none, build command
  empty, build output directory `public`. Every push to `main` then redeploys the site, and other branches get
  preview addresses. To upload without GitHub instead: `npx wrangler pages deploy public`.
  `public/_headers` sets the headers.
- **Cloudflare Workers** (what the dashboard's "Import a repository" creates): `wrangler.jsonc` tells the default
  deploy command, `npx wrangler deploy`, to serve `public/` as static assets; `public/_headers` sets the headers here
  too. Its `name` must match the Worker's name in the dashboard. Leave the build command empty.
- **Vercel:** import the repository with the "Other" framework preset and no build command. `vercel.json` sets
  `outputDirectory: public` and the same headers. From the command line: `npx vercel --prod`.
- **GitHub Pages** cannot send the cross-origin isolation headers. The app works there, but single-threaded: the
  quick grades are unaffected, while the background exact turn solves take 3 to 4 times longer, and more of them reach
  their 60-second limit and keep the quick grade.

### What changes on a hosted copy

- **Everything runs in each visitor's browser.** The host only serves files. Each visitor's hands, sessions and
  settings stay in their own browser's storage; nothing is sent anywhere unless they set up the coach.
- **The AI coach** has no Claude connection outside claude.ai. Visitors can enter their own OpenAI-compatible API in
  Settings, or you can run a coach proxy (see below). A proxy that uses your key pays for everyone's coaching.
- **The background exact solve** ("Refine turn and river grades", on by default) uses up to 768 MB of memory and up
  to 6 threads on the visitor's device while it solves. On a phone or a small laptop it can be slow or fail; the grade
  then keeps its quick value and says why.

### Verifying cross-origin isolation (COOP/COEP)

The multi-threaded solver needs `SharedArrayBuffer`, which browsers only allow on a cross-origin-isolated page.
Without isolation the app still works: it uses the single-threaded bundle.

1. The headers:

   ```
   curl -sI https://your-site.example/ | grep -i "^cross-origin"
   ```

   should print
   `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp` and
   `Cross-Origin-Resource-Policy: same-origin`. A `.wasm` file should come back as `Content-Type: application/wasm`:

   ```
   curl -sI https://your-site.example/pkg-mt/solver_wasm_bg.wasm | grep -i "^content-type"
   ```

2. In the browser's developer console on the deployed page, `crossOriginIsolated` should be `true`.
3. In the app, Settings → Advanced shows a runtime line. On an isolated page it ends with "river solver in WebAssembly (N
   threads, SIMD)", or "(single thread, SIMD)" when isolation or `SharedArrayBuffer` is missing.

## AI coach (optional)

Settings → Advanced → AI coach offers Claude (inside claude.ai), your own coach proxy, or an OpenAI-compatible API called from
the browser. A proxy keeps the API key on a server. `examples/coach-proxy.js` is a zero-dependency example. It
forwards `{ prompt, level }` to an OpenAI-compatible Chat Completions API and streams the answer back as server-sent
events.

- **On the same origin as the app (local):** start the server with the proxy mounted at `/api/coach`, then choose
  "My coach proxy" with the default URL `/api/coach`:

  ```
  COACH_BASE_URL=https://api.openai.com/v1 COACH_MODEL=your-model COACH_API_KEY=... node server.js
  ```

  On Windows PowerShell set the variables first, for example `$env:COACH_BASE_URL = 'https://api.openai.com/v1'`.
  A local OpenAI-compatible server such as `http://127.0.0.1:11434/v1` needs no key.
- **On its own (any host):** static hosts have no `/api/coach`, so run the proxy somewhere else and allow the app's
  origin:

  ```
  COACH_BASE_URL=... COACH_MODEL=... COACH_API_KEY=... COACH_ORIGIN=https://your-site.example node examples/coach-proxy.js
  ```

  It listens on `COACH_PORT` (default 8787). In Settings → Advanced, set the proxy URL to its address, for example
  `https://coach.your-site.example/api/coach`.

## Rebuilding the WebAssembly solver

The solver's source is `solver-wasm/` (Rust). Rebuild after changing it.

1. Install the toolchain once: [rustup](https://rustup.rs), then

   ```
   rustup target add wasm32-unknown-unknown
   cargo install wasm-pack
   rustup toolchain install nightly --component rust-src --target wasm32-unknown-unknown
   ```

   The last line is only needed for the multi-threaded bundle: it rebuilds the standard library for shared memory.
2. Build both bundles into `public/pkg-st` and `public/pkg-mt`:

   ```
   sh solver-wasm/build-wasm.sh            # or, in PowerShell: .\solver-wasm\build-wasm.ps1
   ```

   Pass `st` or `mt` to build only one. Without the nightly toolchain, `all` builds `pkg-st` and skips `pkg-mt`
   with a note.
3. Check them:

   ```
   cd solver-wasm && cargo test --release && cargo test --release --features threads && cd ..
   node tests/t_wasm.js
   ```

   The Rust tests check the solver natively, single-threaded and with the thread pool. `t_wasm.js` loads the built
   `pkg-st` in Node, checks how `pkg-mt` was built, and compares the solver with the JavaScript ones. Node cannot run
   `pkg-mt`'s threads. To time it in a browser, paste `tools/bench_browser.js` into the console of the running app
   and call `await ptBench()`.
