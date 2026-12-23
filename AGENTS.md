# PizzaHub Server — agent notes

## Layout (read first — the obvious guess is wrong)

- The real app is `server site/` (quote the path, it contains a space). The repo root is only a wrapper.
- Two nested git repos: outer `master` tracks **only** `server site/` as a gitlink (mode `160000`, no `.gitmodules`, no remote); the inner repo (`main` → `origin/A09-SERVER-SITE`) holds all code and commits. Commit app changes inside `server site/`, then update the gitlink in the outer repo if needed.
- Run `git status` in **both** repos before editing — uncommitted work has been present in both. Do not clean it up blindly.
- Root `package.json` (mongodb only, no scripts) + root `node_modules/` are stray/untracked. Never install or run anything at the root.
- Both root and `server site/` contain `.vercel/project.json` linking to the **same** Vercel project. `server site/vercel.json` routes all paths to `index.js` (`@vercel/node`); the Vercel Root Directory must be `server site/` — confirm in the dashboard before deploying.
- Stale Next.js leftovers in `server site/`: its `AGENTS.md` agent blocks, `.next/`, and the Next-template `.gitignore`. The app was converted from Create Next App to Express; `next` is not a dependency and not installed. Ignore those blocks; do not run `next dev`/`next build`.

## Commands

All commands run from `server site/` (dotenv loads `.env` relative to cwd — `src/config.js:2`):

```sh
npm install
npm run dev    # node --watch index.js
npm start      # node index.js
npm run check  # node --check on every source file
```

- No build, test suite, lint, typecheck, or formatter exists. Verify with `npm run check`, then run the server and `curl http://localhost:8000/api/health`.
- Startup connects to MongoDB, pings it, and creates indexes **before** listening (`index.js:77-97`). If MongoDB is unreachable the process exits 1 without ever opening the port — `/api/health` cannot be used to diagnose a down/unreachable DB at boot.

## Environment

- Copy `server site/.env.example` → `server site/.env`. Defaults: `PORT=8000`, DB `pizzahub` (via **`DB_NAME`**; legacy `MONGODB_DATABASE` still read as fallback), frontend `http://localhost:3000`, auth algorithms `EdDSA,RS256,ES256`, no default audience/issuer enforcement (`src/config.js`).
- CORS allowlist comes from comma-separated **`FRONTEND_URL`** (first entry also drives Stripe redirects). `CLIENT_URL` is accepted as an alias and appended if not already listed. Localhost (any port, non-production) and `https://*.vercel.app` previews are also allowed; there is no wildcard.
- If `STRIPE_PRICE_ID` is unset, checkout fails with a clear 500 — there is intentionally no hardcoded price fallback.
- Never print or commit `.env` values (MongoDB URI, Stripe keys, ImgBB key).
- Better Auth runs in the sibling frontend repo (`client/client/src/lib/auth.js`): its `BETTER_AUTH_URL` must be the **frontend** origin (prod: `https://client-eight-xi-76.vercel.app`), never the Express backend URL — a backend-domain value there caused production "Invalid Origin" on every login. Frontend `trustedOrigins` also accepts `https://*.vercel.app` + request origin; JWKS endpoint is `/api/auth/jwks` (not `/.well-known/jwks.json`).

## Architecture

- Entry: `server site/index.js` — Express 5, ESM (`"type": "module"`). `start()` (DB ping → indexes → `listen()`) runs **only** when executed directly and not on Vercel (`VERCEL` env); importing `app` is side-effect-free for serverless/test harnesses, and handlers connect lazily via `getDb()`. Note: on Vercel, `ensureIndexes` does not auto-run at boot.
- Mounts: `/api/products`, `/api/orders`, `/api/users`, `/api/upload`, `/api/stripe`, plus `/` and `/api/health`.
- `src/db.js` — one process-wide `MongoClient` promise (`maxPoolSize: 10`, DB name from `DB_NAME`); created once, closed only on graceful shutdown. Never close it per-request (that caused `MongoTopologyClosedError` historically). `ensureIndexes` uses `Promise.allSettled` and now logs rejected jobs.
- `src/auth.js` — verifies Bearer JWTs issued by a separate Next.js/Better Auth frontend (not in this repo) via cached remote JWKS resolvers; Express holds no auth secret. JWKS URL comes from `AUTH_JWKS_URL` if set, otherwise derived per frontend origin trying `/.well-known/jwks.json` then `/api/auth/jwks` (working endpoint is cached). `iss`/`aud` are enforced **only** if `AUTH_ISSUER`/`AUTH_AUDIENCE` are explicitly set — Better Auth tokens have no `aud` by default, and a hardcoded audience default previously rejected valid tokens. Misconfiguration/unreachable JWKS returns 500/503 (fail-closed, distinct from 401 invalid/expired). Trusted identity is `req.dbUser`, loaded from the **`user`** collection (singular, Better Auth convention — not `users`); `sub` maps via ObjectId-or-string fallback. Roles: `user` | `vendor` | `admin`.
- `src/helpers.js` — response envelope `{ success, message, data }`; duplicate-key (`11000`) → `409`; 5xx messages are masked. Reuse `ok()`/`fail()` instead of ad-hoc JSON.
- Collections: `products`, `orders`, `payments`, `stripe_events`, `user`.

## Invariants — easy to break, costly to debug

- **Stripe webhook ordering:** `POST /api/stripe/webhook` is registered with `express.raw()` *before* `express.json()` (`index.js:45-63`). Moving it breaks signature verification.
- **Premium only comes from Stripe:** activation happens in the webhook (idempotent via unique `stripe_events.eventId`, price/qty/amount re-verified against the Stripe API in `src/routes/stripe.js`) or via `syncFromStripe`. Profile updates may only change `name`/`image` — `role`/`premium` are never client-updatable (`src/routes/users.js:16-18`).
- **Product lifecycle:** new/edited products are `pending`; only `approved` products are publicly visible. Editing an approved product with changes sends it back to `pending` (`src/routes/products.js:103`). Free vendors are capped at 3 non-rejected products. Valid categories are the hardcoded list in `src/config.js:21-28`.
- **Order lifecycle:** valid targets are defined by the `transitions` map (`src/routes/orders.js:18-22`); customers can cancel only `pending` orders; duplicate active orders for same customer/product/date are rejected with `409`.
- **Upload is unauthenticated by design** (pre-signup): `POST /api/upload/image`, in-memory per-IP rate limit (20/min, lost on restart), 5 MB JPG/PNG/WEBP/GIF via multer memory storage, forwarded to ImgBB (`src/routes/upload.js`). Requires `IMGBB_API_KEY` in the **server** env (Vercel `server-site` project) — without it every upload 500s `Image upload is not configured`. Never put it in frontend/`NEXT_PUBLIC_` vars.
- Keep literal routes (`/mine`, `/admin/all`, `/incoming`) declared before `/:id` routes in each router.
