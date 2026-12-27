# Twiggy Genie — Comprehensive QA & Test Report

**Date:** 2026-12-27  
**Environment:** Windows (Node.js 22, PowerShell 5.1), local SQLite database (`backend/prisma/dev.db`), Next.js 16.5.3, Express 5, Prisma 6.19.3, `@modelcontextprotocol/sdk` 1.27.1.

## 1. Commands Executed

| Command | Result | Notes |
| --- | --- | --- |
| `node` dataset audit on `dataset/twiggy_genie_v1/*` | PASS | 120 restaurants (9 closed), 3,000 dishes, 40 intents, 0 duplicates, 0 orphan dishes, 0 invalid prices/prep times, 0 null allergens, 6 prompt-injection descriptions |
| `cd backend; npm run build` | PASS | Prisma generate + `tsc -p tsconfig.json` succeeded with 0 errors |
| `cd frontend; npx tsc --noEmit` | PASS | 0 TypeScript errors |
| `cd frontend; npm run lint` (baseline) | FAIL | 5 `react-hooks/set-state-in-effect` ESLint errors in `frontend/src/app/page.tsx` |
| `cd frontend; npm run lint` (after fixes) | PASS | 0 errors, 0 warnings |
| `cd frontend; npm run build` | PASS | Next.js production build succeeded (`/` and `/_not-found` prerendered) |
| `cd backend; npm test` (baseline) | PASS | 52/52 passed (`tests/core.test.ts`) |
| `cd backend; npx vitest run --fileParallelism=false` (after fixes) | PASS | **65/65 passed** (`tests/core.test.ts`: 52, `tests/security-and-edge-cases.test.ts`: 13) |
| Baseline 40-intent eval (`eval-baseline.json`) | 37/40 (92.5%) | 3 failures: intent 5 (plural `"paneer biryanis"` / missing ₹2,000 notice), intents 15 & 29 (agent stripped `"biryani"` as cuisine + no Delhi/Pune Chicken Biryani in dataset) |
| Updated 40-intent eval (`evaluation-results.json`) | **38/40 (95.0%)** | 0 violations across all categories; intents 15 & 29 reflect verified catalog absence in Delhi/Pune |

| `cd backend; npx prisma validate` (PostgreSQL schema, placeholder URLs) | PASS | `The schema at prisma\schema.prisma is valid` |
| `cd backend; npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script` | PASS | Generated `backend/prisma/migrations/0001_init/migration.sql` (16 tables, 5 enums, 26 indexes, 24 foreign keys); stripped UTF-8 BOM added by PowerShell 5.1 |
| `cd backend; npm run build` (PostgreSQL Prisma Client) | PASS | `prisma generate && tsc -p tsconfig.json` succeeded with 0 errors |
| `cd backend; npm run test:sqlite; npx prisma generate` | PASS | **65/65 passed** (`tests/core.test.ts`: 52, `tests/security-and-edge-cases.test.ts`: 13) in 53.34s; PostgreSQL Prisma Client restored afterward |
| `cd frontend; npm run lint` (final) | PASS | 0 errors, 0 warnings |
| `cd frontend; npx tsc --noEmit` (final) | PASS | 0 TypeScript errors |
| `cd frontend; npm run build` (final) | PASS | Next.js production build succeeded (`/` and `/_not-found` prerendered) |
| `npx prisma migrate deploy` against live PostgreSQL | BLOCKED | No live PostgreSQL / Neon instance or running Docker daemon in this environment |
| Playwright browser E2E | BLOCKED | Playwright not installed in repository |

> Note: During parallel execution of both Vitest files under CPU load, 1 bcrypt(12) test hit the default 5,000 ms timeout (`registers and logs in with a persisted account profile`). Updating `backend/package.json` to `--fileParallelism=false` eliminates SQLite/CPU contention and all 65/65 tests pass deterministically. Note also that `npm run test:sqlite` tested the SQLite runtime (NOT PostgreSQL).

## 2. Automated Test Coverage Summary (65 Tests)

### `backend/tests/core.test.ts` (52 tests — ALL PASS)
- Bearer authentication & isolated eval identities
- Persistent conversation transcripts & cross-user access denial
- Profile persistence, registration, login, duplicate email (`409 EMAIL_IN_USE`)
- HttpOnly cookie session restore & logout
- Dish search filtering (cuisine, price range, rating, ETA, Jain-friendly, invalid range)
- Group cart isolation, membership enforcement, and per-member guardrail validation
- Backend order lifecycle simulator (`PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED`), status history, notifications
- Diet, allergen (`UNKNOWN_ALLERGENS` fail-closed), budget, and >₹2,000 confirmation enforcement
- Confirmation invalidation on cart change
- MCP Streamable HTTP session (`initialize`, `tools/list` of 18 tools, `tools/call`, `DELETE /mcp`)
- Hinglish dish requests, time-aware suggestions, usual orders
- Free-text search, desserts, 1-char typo tolerance (`idili` -> `idli`)
- Multi-turn context (ordinals 1st–5th, "Make it two", "Replace it", restaurant selection -> menu)
- Closed restaurant dish flagging & add-to-cart rejection
- Explicit order tracking (`track_order`), disambiguation for multiple active orders, cancellation (`cancel_order`)
- Order status SSE stream (`GET /api/orders/:id/events`)
- ETA-minus-2-minute delivery reminders (one-shot, skips cancelled/delivered)
- Payment failure path & 30-minute pending-order UI hiding (record retained)

### `backend/tests/security-and-edge-cases.test.ts` (13 tests — ALL PASS)
- `/health` database connectivity check + security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, no `X-Powered-By`)
- Malformed JSON returns clean `400 INVALID_JSON`
- Tampered Bearer header rejected even when valid cookie exists; wrong scheme, expired JWT, invalid email, short/oversized password, wrong login password all rejected
- Partial `PATCH /api/profile` preserves existing `diet`, `allergens`, `city`, and `budget`
- Allergen alias normalization (`peanuts`->`peanut`, `tree nuts`->`tree_nut`, `milk`->`dairy`, `eggs`->`egg`, `prawns`->`shellfish`, `soya`->`soy`, `wheat`->`gluten`) blocks cart additions on backend
- Restaurant search filters (`openOnly`, `vegetarian`, `minRating`, `maxPriceBand`, `maxEtaMinutes`) + variable computed ETAs
- Cart clear (`DELETE /api/cart`), `quantity: 0` removal, negative quantity rejection, mixed-restaurant rejection
- Confirmation attack matrix: cross-user theft (`404`), expired (`410`), price change (`409`), restaurant closed after preview (`422`), concurrent payment verification (1 order created), reused confirmation (`409`)
- Exact ₹2,000 boundary (`confirmationThreshold: false`) vs ₹2,001 (`confirmationThreshold: true`, `409 HIGH_VALUE_CONFIRMATION_REQUIRED`)
- Invalid webhook signature (`401`), invalid transition `PLACED -> DELIVERED` (`409`), idempotent duplicate `ACCEPTED -> ACCEPTED`
- Direct prompt injection patterns + indirect injection in dataset restaurant `R023` description (address unchanged, 0 orders) + vague statements `"looks good"` / `"maybe"` do not place orders
- Real `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport` over TCP HTTP `/mcp`: unauthenticated rejected (`401`), all 8 required tools listed, tool execution works, diet & negative quantity rejected, cross-user session hijack rejected (`404`)
- Concurrent cross-restaurant cart additions cannot mix restaurants (`<= 1` distinct `restaurantId`)

## 3. Evaluation Suite Results (`backend/evaluation-results.json`)

- **Executed:** 2026-12-27T02:07:00.974Z against local backend (`http://localhost:3098`)
- **Total intents:** 40 (≥ 25 required)
- **Passed:** 38
- **Failed:** 2 (intents #15 and #29: `"chicken biryani for two"` in Delhi & Pune — dataset contains 0 Chicken Biryani dishes in Delhi/Pune; Hyderabad=24, Chennai=26, Mumbai=23)
- **Task success rate:** 95.0%
- **Dietary violations:** 0
- **Allergen violations:** 0
- **Budget / confirmation violations:** 0
- **Unauthorized access violations:** 0
- **Incorrect order placements:** 0
- **Average tool calls per task:** 1.70
- **Average latency:** 258.70 ms
- **Total execution time:** 10,412 ms
- **Cost:** $0.00 (measured — deterministic rule-based agent makes no external paid LLM API calls)

## 4. Bugs Found and Fixed

1. **P0 — Partial `PATCH /api/profile` wiped diet/allergens/city** (`backend/src/auth.ts`): `profileSchema` defaults overwrote omitted fields. Fixed with true partial merge against existing DB record.
2. **P0 — Allergen alias mismatch** (`backend/src/guardrails.ts`): Frontend placeholder suggested `"peanuts"` while dataset uses `"peanut"`. Added `normalizeAllergen` alias map so plural/synonym inputs are enforced consistently.
3. **P0 — Tampered Bearer header masked by cookie fallback** (`backend/src/auth.ts`): `authMiddleware` fell through to cookie when an explicit `Authorization` header failed. Fixed to fail closed whenever an explicit `Authorization` header is present.
4. **P0 — Race conditions in cart and payment verification** (`backend/src/services.ts`): Wrapped `addToCart` and `updateCartItem` in serializable transactions and passed `tx` into `assertValidConfirmation`/`cartGuardrailProfiles` inside `verifyDevelopmentPayment`.
5. **P0 — Weak/placeholder `JWT_SECRET` accepted in production** (`backend/src/auth.ts`): Added rejection of placeholder or `< 32` char secrets when `NODE_ENV=production`.
6. **P1 — Restaurant search missing M2 filters and computed ETA** (`backend/src/services.ts`, `backend/src/app.ts`, `backend/src/mcp.ts`): Added `vegetarian`, `minRating`, `maxPriceBand`, `maxEtaMinutes`, plus computed `etaMinutes`, `travelMinutes`, `minPrice`, `maxPrice`, `hasVeg`.
7. **P1 — Missing cart clear and `quantity: 0` removal** (`backend/src/services.ts`, `backend/src/app.ts`): Added `DELETE /api/cart` and handled `quantity: 0` as removal on `PUT /api/cart/items/:dishId`.
8. **P1 — Missing security headers, rate limiting, malformed JSON handler, and MCP CORS header** (`backend/src/app.ts`): Added security headers, configurable per-IP rate limiting, clean `400 INVALID_JSON`, multi-origin CORS, and exposed `Mcp-Session-Id`.
9. **P1 — Unbounded in-memory Maps & EventEmitter listener limit** (`backend/src/agent.ts`, `backend/src/mcp.ts`, `backend/src/orderEvents.ts`): Added LRU cap (500) on chat states, idle TTL (60m) + cap (500) on MCP sessions, and `setMaxListeners(0)` on `orderEvents`.
10. **P1 — Frontend `signOut()` left stale user state** (`frontend/src/app/page.tsx`): Cleared cart, options, restaurantOptions, preview, messages, trackedOrderId, etc. on sign-out.
11. **P1 — Frontend ESLint errors & hardcoded ETA** (`frontend/src/app/page.tsx`): Fixed all 5 `react-hooks/set-state-in-effect` errors, removed hardcoded `"Open · 30–40 min"`, and rendered clickable restaurant cards for `search_restaurants` results.
12. **P1 — Agent query parsing bugs** (`backend/src/agent.ts`): Stopped stripping `"biryani"` as a cuisine filter when searching dish names, singularized `"biryanis"`, stripped allergy/stopword phrases, and added high-value ₹2,000 confirmation notice for multi-portion requests.
13. **P1 — Docker/Compose path bugs** (`backend/Dockerfile`, `docker-compose.yml`): Fixed `COPY dataset /app/dataset` (was `/dataset`), aligned SQLite volume/URL to `/app/prisma/dev.db`, and added `HEALTHCHECK` + explicit `0.0.0.0` binding.

## 5. Remaining / Blocked Items

- **Live PostgreSQL execution:** `prisma/schema.prisma` is now PostgreSQL (`DATABASE_URL` + `DIRECT_URL`) with checked-in `backend/prisma/migrations/0001_init/migration.sql` validated offline. Running `npx prisma migrate deploy`, `npm run db:seed`, and `npm test` against a live Neon PostgreSQL database requires your connection strings (not available in this environment).
- **Playwright / live browser E2E:** Not installed in the repository; frontend was verified via TypeScript, ESLint, and Next.js production build.
- **External desktop MCP client GUI:** Claude Desktop / Cursor / MCP Inspector GUI apps were not launched in this headless environment; Streamable HTTP was validated via `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport`.
- **Real payment gateway:** Not configured (development simulator is intentionally disabled by default in production unless `ALLOW_DEV_PAYMENT_SIMULATOR=true`).
- **In-memory single-instance state:** Rate limits, chat conversation cache, MCP session map, and SSE `EventEmitter` are process-local (keep Render at 1 instance until Redis is introduced).
- **Live cloud deployment smoke test:** BLOCKED — no Render/Vercel/Neon deployment credentials or authorization provided.
- **Tracked dataset archive:** `1797832421911-twiggy_genie_v1.zip` is already tracked in Git (left intact pending user decision to `git rm --cached` if undesired).
- **Leftover local SQLite files:** Temporary `backend/dev.db` and `backend/prisma/validation-session-*.db` files exist locally (now ignored by `.gitignore`) and were left untouched to preserve local data.
