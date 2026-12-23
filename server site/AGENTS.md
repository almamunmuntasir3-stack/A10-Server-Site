# Notunbazar Server — agent notes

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

- Copy `server site/.env.example` → `server site/.env`. Defaults: `PORT=8000`, DB `bechedaw` (via **`DB_NAME`**; legacy `MONGODB_DATABASE` still read as fallback), frontend `http://localhost:3000`, auth algorithms `EdDSA,RS256,ES256`.
- CORS allowlist comes from comma-separated **`FRONTEND_URL`** (first entry also drives Stripe redirects). `CLIENT_URL` is accepted as an alias and appended if not already listed. Localhost (any port, non-production) and `https://*.vercel.app` previews are also allowed; there is no wildcard.
- Payments are per-order Stripe Checkout (mode `payment`); amounts always come from the order/listing in MongoDB. `STRIPE_CURRENCY` defaults to `bdt`. Without `STRIPE_SECRET_KEY`, checkout and refunds fail with a clear 503 — never fake success.
- `GEMINI_API_KEY` (optional, backend-only) powers the AI assistant; without it `/api/ai/chat` still answers from real listings via local search.
- Never print or commit `.env` values (MongoDB URI, Stripe keys, ImgBB key, Gemini key).
- Better Auth runs in the sibling frontend repo (`client/client/src/lib/auth.js`): its `BETTER_AUTH_URL` must be the **frontend** origin (prod: `https://client-eight-xi-76.vercel.app`), never the Express backend URL — a backend-domain value there caused production "Invalid Origin" on every login. Frontend `trustedOrigins` also accepts `https://*.vercel.app` + request origin; JWKS endpoint is `/api/auth/jwks` (not `/.well-known/jwks.json`). JWT audience is `bechedaw-api` on both sides (`JWT_AUDIENCE` client, `AUTH_AUDIENCE` server); the server also accepts the configured legacy audience during migration.

## Architecture

- Entry: `server site/index.js` — Express 5, ESM (`"type": "module"`). `start()` (DB ping → indexes → `listen()`) runs **only** when executed directly and not on Vercel (`VERCEL` env); importing `app` is side-effect-free for serverless/test harnesses, and handlers connect lazily via `getDb()`. Note: on Vercel, `ensureIndexes` does not auto-run at boot (it also seeds the default categories when empty).
- Mounts: `/api/listings`, `/api/orders`, `/api/users`, `/api/categories`, `/api/reviews`, `/api/payments`, `/api/admin`, `/api/ai`, `/api/notifications`, `/api/upload`, plus `/` and `/api/health`.
- `src/db.js` — one process-wide `MongoClient` promise (`maxPoolSize: 10`, DB name from `DB_NAME`); created once, closed only on graceful shutdown. Never close it per-request (that caused `MongoTopologyClosedError` historically). `ensureIndexes` uses `Promise.allSettled` and logs rejected jobs.
- `src/auth.js` — verifies Bearer JWTs issued by the separate Next.js/Better Auth frontend via cached remote JWKS resolvers; Express holds no auth secret. Trusted identity is `req.dbUser`, loaded from the **`user`** collection (singular, Better Auth convention — not `users`); `sub` maps via ObjectId-or-string fallback. Roles: `user` | `seller` | `admin` (legacy `vendor` normalized to `seller`). `requireApprovedSeller` gates seller writes; `requireNotBanned` gates buy/pay/review actions; `optionalAuth` personalises public reads.
- `src/helpers.js` — response envelope `{ success, message, data }`; duplicate-key (`11000`) → `409`; 5xx messages are masked. Reuse `ok()`/`fail()` instead of ad-hoc JSON. `src/market.js` enriches listings/orders with category/seller/rating data; `src/validate.js` holds ObjectId/string/price/address validators.
- Collections: `listings`, `categories`, `orders`, `payments`, `reviews`, `sellerApplications`, `notifications`, `stripe_events`, `user`.

## Invariants — easy to break, costly to debug

- **Stripe webhook ordering:** `POST /api/stripe/webhook` is registered with `express.raw()` *before* `express.json()` (`index.js`). Moving it breaks signature verification. Only the signed webhook marks an order paid/confirmed (amount re-verified against the DB order; `stripe_events.eventId` unique for idempotency).
- **Roles/prices are never client-set:** profile updates whitelist fields (`role`/`sellerStatus`/`isBanned`/`wishlist` excluded); order amount and seller always come from the listing document; seller identity comes from the verified token, never the body.
- **Listing lifecycle:** new/edited approved listings are `pending`; only `approved` listings are public (`active` is a filter alias, never stored). Deleting a listing never deletes orders (orders snapshot title/image/price).
- **Order lifecycle:** `pending → confirmed` happens only via verified payment; seller marks `confirmed → shipped` (paid only); buyer/seller mark `delivered`; unpaid pending/confirmed can be cancelled, paid ones need an admin Stripe refund. One review per delivered order (unique `orderId`).
- **Seller approval:** signup-as-seller creates a pending `sellerApplications` record (client `databaseHooks …after`); in-app applications go through `POST /api/users/me/become-seller` (one pending at a time). Admin PATCH sets both the application and `user.role/sellerStatus`.
- **Upload is unauthenticated by design** (pre-signup): `POST /api/upload/image`, in-memory per-IP rate limit (20/min, lost on restart), 5 MB JPG/PNG/WEBP/GIF via multer memory storage, forwarded to ImgBB (`src/routes/upload.js`). Requires `IMGBB_API_KEY` in the **server** env — without it every upload 500s `Image upload is not configured`. Never put it in frontend/`NEXT_PUBLIC_` vars.
- Keep literal routes (`/mine`, `/stats`, `/admin/all`, `/incoming`, `/top`, `/seller/me`) declared before `/:id` routes in each router.
