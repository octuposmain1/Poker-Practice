# Account and sync API (Wave 2.2, ADR-015)

A Cloudflare Worker of its own (`poker-practice-api`) with a D1 database. The static site in `public/` calls it
across origins with a bearer token; nothing in the site's own build depends on it, so the site deploys as before
whether or not this API exists. Accounts stay off in the app until `<meta name="pt-api">` in `public/index.html`
names the API's address.

## What it does
- **Sign-in**: passkeys (WebAuthn, discoverable credentials, `@simplewebauthn/server`) and Google (OAuth code flow
  with PKCE; no Google script runs on the page, so the site's `COEP: require-corp` stays as it is). A signed-in
  player can add more passkeys and link Google.
- **Sessions**: a random 32-byte bearer token, kept as a SHA-256 hash, 180 days. No cookies, so no CSRF.
- **Sync**: hands and runs as documents with a per-account change counter (`seq`); a device pulls what changed after
  its last `seq` and pushes its outbox in batches of 50. Deletes travel as tombstones; the newest 5,000 per account
  are kept, and a device that last pulled before older ones were pruned gets `410 resync` and pulls the account again.
- **Ledgers** (Elo, ladder, Daily Cup): one versioned copy each; a stale write gets 409 with the current copy and the
  app merges with each module's own `merge()`.
- **Limits**: 20,000 hands and sessions per account (when full, the oldest unstarred hands roll off; sessions and starred hands never do), 48 KB per document, 512 KB per ledger, 1 MB per request.
- **Delete account**: removes every row for the account.
- **Abuse limits**: caps are checked inside each write batch, so parallel requests cannot pass them. Sign-in
  steps need no token, so add a Cloudflare rate-limiting rule for `/api/auth/*` (for example 30 requests a minute
  per IP) in the dashboard once the API is public. The ladder and Daily Cup ledgers grow slowly (a few KB a month);
  unlike Elo they are not compacted, which would only matter near the 512 KB cap.

## Decision (ADR-015)
D1 instead of the roadmap's Postgres: it runs inside the Cloudflare account the site already uses, costs nothing at
this size, and needs no separate host or connection pooling. Data is plain rows, so moving to Postgres later is a dump
and reload. The Elo ledger is still written by the browser; a server-checked rating needs server-side grading
(Wave 3 ranked play).

## Set it up (once)
1. `cd api && npm install`
2. `npx wrangler login`
3. `npx wrangler d1 create poker-practice-db`, then paste the printed `database_id` into `wrangler.jsonc`.
4. `npm run migrate:remote`
5. In `wrangler.jsonc`, set `ORIGINS` to the site's address(es). Each site's host name is also its passkey domain,
   so passkeys made on one address do not work on another.
6. `npm run deploy`, then put the printed `https://poker-practice-api.….workers.dev` address in
   `<meta name="pt-api" content="…">` in `public/index.html`.

### Google sign-in (optional; without it only passkeys show)
1. In Google Cloud Console: APIs & Services → OAuth consent screen (External, app name, support email), then
   Credentials → Create credentials → OAuth client ID → Web application.
2. Authorized redirect URI: `https://poker-practice-api.….workers.dev/api/auth/google/callback`
3. `npx wrangler secret put GOOGLE_CLIENT_ID` and `npx wrangler secret put GOOGLE_CLIENT_SECRET`
   (secrets live in Cloudflare only, never in this repo).

Only the `openid profile` scopes are asked for; the API keeps Google's account id and first name, not the email.

## Test
`node tests/t_api.mjs` runs the Worker locally (local D1), a stand-in for Google's token endpoint, and a two-device
browser run with a virtual passkey. `node tests/t_api.mjs http` skips the browser part.
