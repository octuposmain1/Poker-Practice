# Poker decision trainer (standalone)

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
```

Each prints PASS or FAIL per check and exits with code 1 on any failure. `docs/phase1` to `docs/phase5` hold the
results of each phase.

## Deploying

Publish the `public/` folder as it is: there is no build step, and the WebAssembly bundles (`public/pkg-st`,
`public/pkg-mt`) are committed.

- **Cloudflare Pages:** create a project from the repository with no framework preset, an empty build command and
  `public` as the build output directory, or upload the folder directly: `npx wrangler pages deploy public`.
  `public/_headers` sets the headers.
- **Vercel:** import the repository with the "Other" framework preset and no build command. `vercel.json` sets
  `outputDirectory: public` and the same headers. From the command line: `npx vercel --prod`.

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
3. In the app, Settings shows a runtime line. On an isolated page it ends with "river solver in WebAssembly (N
   threads, SIMD)", or "(single thread, SIMD)" when isolation or `SharedArrayBuffer` is missing.

## AI coach (optional)

Settings → AI coach offers Claude (inside claude.ai), your own coach proxy, or an OpenAI-compatible API called from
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

  It listens on `COACH_PORT` (default 8787). In Settings, set the proxy URL to its address, for example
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
