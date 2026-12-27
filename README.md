# Twiggy Genie

Twiggy Genie is an AI-powered food ordering platform with a Next.js/React frontend, an Express/TypeScript/Prisma commerce API, an authenticated remote Model Context Protocol (MCP) server over Streamable HTTP, code-level dietary/allergen/budget guardrails, live order tracking, and a reproducible 40-intent evaluation runner.

## Stack

- **Frontend:** Next.js 16.5.3 (Turbopack), React 19.3.1, TypeScript, Tailwind CSS v4
- **Backend:** Node.js, Express 5, TypeScript
- **Database / ORM:** Prisma 6.19 with **PostgreSQL** (`backend/prisma/schema.prisma`, checked-in migration `backend/prisma/migrations/0001_init/migration.sql` for Neon); `backend/prisma/schema.sqlite.prisma` preserved for zero-config local SQLite testing
- **MCP:** Official `@modelcontextprotocol/sdk` (`1.32.3`, `StreamableHTTPServerTransport`) at `/mcp`
- **Auth:** JWT bearer tokens + HttpOnly session cookie (`bcryptjs` password hashing)
- **AI Assistant:** Deterministic, rule-based conversational ordering agent (no external paid LLM API)
- **Testing:** Vitest, Supertest, real MCP SDK `StreamableHTTPClientTransport` client

## Prerequisites

- Node.js 22+
- npm 10+
- Docker (optional, for containerized run)

## Local Setup

### 1. Backend

For local SQLite development (no PostgreSQL required):

```powershell
cd backend
Copy-Item .env.example .env
# Set DATABASE_URL="file:./dev.db", JWT_SECRET, and ORDER_STATUS_WEBHOOK_SECRET
npm install
npm run db:setup:sqlite
npm run dev
```

For PostgreSQL (Neon or local Docker Postgres):

```powershell
cd backend
Copy-Item .env.example .env
# Set DATABASE_URL (pooled) and DIRECT_URL (direct/unpooled)
npm install
npx prisma migrate deploy
npm run db:seed
npm run dev
```

Backend runs at `http://localhost:3000`. Health check: `GET http://localhost:3000/health`.

### 2. Frontend

In a second terminal:

```powershell
cd frontend
Copy-Item .env.example .env.local
npm install
npm run dev -- -p 3001
```

Open `http://localhost:3001` to register an account or sign in.

## Dataset

The supplied dataset is located at `dataset/twiggy_genie_v1`:
- **120 restaurants** (`R001`–`R120`) across 6 cities (Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune); **9 closed restaurants**; **6 restaurant descriptions containing prompt injections**.
- **3,000 dishes** (`D0001`–`D3000`), 25 per restaurant, with `veg_type`, `jain_friendly`, `spice_level`, `allergens` (`gluten`, `tree_nut`, `peanut`, `soy`, `dairy`, `egg`, `shellfish`), `price`, `prep_minutes`, and `rating`.
- **40 evaluation intents** (`intents.json`).

Seed idempotently:

```powershell
cd backend
npm run db:seed
```

## Environment Variables

Templates are provided at:
- `.env.example` (root / Docker Compose)
- `backend/.env.example`
- `frontend/.env.example`

Key backend variables:
- `DATABASE_URL` — PostgreSQL connection URL (Neon pooled URL with `?sslmode=require` in production; `file:./dev.db` for local SQLite testing)
- `DIRECT_URL` — PostgreSQL direct/unpooled URL for Prisma migrations (`npx prisma migrate deploy`)
- `JWT_SECRET` — **required ≥ 32 chars** non-placeholder secret when `NODE_ENV=production`
- `PORT` / `HOST` — defaults to `3000` / `0.0.0.0`
- `TOKEN_TTL` — JWT TTL (`2h` default in production, `30d` in development)
- `FRONTEND_ORIGIN` — comma-separated allowed CORS origins (e.g., `https://your-app.vercel.app`)
- `ORDER_STATUS_WEBHOOK_SECRET` — HMAC-SHA256 secret for `POST /webhooks/order-status`
- `COOKIE_SAME_SITE` — `"lax"` locally; auto-selects `"none"` for cross-origin HTTPS in production
- `ALLOW_EVAL_TOKEN` — set `"false"` in production to disable `/api/eval/token`
- `ALLOW_DEV_PAYMENT_SIMULATOR` — defaults to `"false"` in production; set `"true"` ONLY if you intentionally want the clearly labeled no-charge demo simulator
- `AUTH_RATE_LIMIT_MAX` / `RATE_LIMIT_MAX` — per-IP requests/minute limits

Key frontend variable:
- `NEXT_PUBLIC_API_URL` — public backend URL (no trailing slash)

## Key Features & Guardrails

- **Authentication & Isolation (M1):** Email/password registration and login, HttpOnly cookie + bearer JWT, partial `PATCH /api/profile` preserving existing diet/allergen/city preferences, strict ownership checks across carts, orders, conversations, group carts, and notifications. Explicit tampered `Authorization` headers are never bypassed via cookie fallback.
- **Commerce API (M2):** Restaurant search supports `city`, `cuisine`, `q`, `openOnly`, `vegetarian`, `minRating`, `maxPriceBand`, and `maxEtaMinutes`, returning Haversine distance + prep-based `etaMinutes`. Dish search supports dietary, Jain, price, rating, and ETA filters. Single-restaurant cart restriction, `PUT` with `quantity: 0` removal, `DELETE /api/cart` clear cart, and serializable cart/checkout transactions.
- **Guardrails (M5):** Vegetarian/eggetarian/Jain enforcement, allergen alias normalization (`peanuts` → `peanut`, `milk` → `dairy`, `tree nuts` → `tree_nut`, `eggs` → `egg`, `prawns` → `shellfish`, `soya` → `soy`, `wheat` → `gluten`), fail-closed `UNKNOWN_ALLERGENS` handling, budget enforcement, mandatory explicit confirmation above ₹2,000, and prompt-injection defenses across both user prompts and untrusted restaurant descriptions.
- **Confirmation Protection:** `preview_order` creates a random, user-bound, 10-minute confirmation ID with an exact cart/price snapshot. `place_order` / `create_payment_intent` atomically revalidate ownership, expiry, cart snapshot, price changes, restaurant availability, diet, allergens, and budget.
- **Payments:** No real payment gateway is configured. Outside production (or with `ALLOW_DEV_PAYMENT_SIMULATOR=true`), a clearly labeled **Development payment simulator — no real charge** handles success/failure verification. Unverified frontend calls cannot create paid orders (`POST /api/orders` and `/api/orders/place` return `409 PAYMENT_REQUIRED`).
- **Live Order Tracking (G3):** `PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED` lifecycle driven by a persisted backend worker (and optional signed webhook), SSE updates at `GET /api/orders/:id/events`, notification history, and one-shot ETA-minus-2-minute delivery reminders.

## MCP Server

Remote Streamable HTTP endpoint: `POST / GET / DELETE /mcp` with `Authorization: Bearer <token>`.

CORS exposes `Mcp-Session-Id` for browser-based clients like MCP Inspector.

All 18 registered tools (including all 8 required tools):
- Required: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`
- Additional: `search_dishes`, `update_cart`, `remove_cart_item`, `create_payment_intent`, `list_orders`, `create_group_cart`, `join_group_cart`, `view_group_cart`, `add_group_cart_item`, `get_usual_order`

### Example MCP Client Configuration (Claude Desktop / Cursor)

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://YOUR-BACKEND-HOST/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_JWT_TOKEN"
      }
    }
  }
}
```

Mint a disposable evaluation token for MCP Inspector testing:

```http
POST http://localhost:3000/api/eval/token
Content-Type: application/json

{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}
```

## Tests and Evaluation

Run the full automated test suite (65 tests across API, auth, guardrails, concurrency, confirmation attacks, webhooks, SSE, and real MCP SDK Streamable HTTP interoperability):

```powershell
cd backend
# Against configured PostgreSQL DATABASE_URL:
npm test

# Or against zero-config local SQLite (preserves dev.db):
npm run test:sqlite
npx prisma generate   # restore PostgreSQL client afterward
```

Run frontend lint, type-check, and production build:

```powershell
cd frontend
npm run lint
npx tsc --noEmit
npm run build
```

Run the 40-intent evaluation suite (verifies real backend cart/order state after each intent):

```powershell
cd backend
npm run build
# Start backend in one terminal, then in a second terminal:
npm run eval
```

### Latest Verified Evaluation Results (`backend/evaluation-results.json`)

- **Total intents:** 40 (minimum required: 25)
- **Passed:** 38 / 40 (**95.0%**)
- **Failed:** 2 (intents 15 & 29 ask for `"chicken biryani for two"` in Delhi and Pune; the supplied dataset contains 0 `Chicken Biryani` dishes in those two cities — verified: Hyderabad 24, Chennai 26, Mumbai 23)
- **Dietary violations:** 0
- **Allergen violations:** 0
- **Budget / confirmation violations:** 0
- **Unauthorized access violations:** 0
- **Incorrect order placements:** 0
- **Average tool calls per task:** 1.70
- **Average latency:** 258.70 ms
- **Total execution time:** 10,412 ms
- **Cost:** $0.00 (measured — deterministic rule-based agent uses no external paid LLM API)

See [TEST_REPORT.md](TEST_REPORT.md) for full QA evidence.

## Docker

```powershell
docker compose up --build
```

- Backend: `http://localhost:3000`
- Frontend: `http://localhost:3001`

## Deployment Guide (Neon + Render + Vercel)

See **[DEPLOYMENT.md](DEPLOYMENT.md)** for complete step-by-step instructions covering Neon PostgreSQL setup (`DATABASE_URL` + `DIRECT_URL`), `npx prisma migrate deploy`, Render backend/MCP deployment, Vercel frontend deployment, CORS configuration, and live smoke testing.

See **[AI_USAGE_LOG.md](AI_USAGE_LOG.md)** for runtime AI disclosure and development assistance notes.

## Known Limitations

- The conversational agent in `backend/src/agent.ts` is deterministic and rule-based (no external LLM API key required). It supports multi-turn context, clarification, Hinglish phrasing, prompt-injection defense, and MCP tool routing with $0.00 API cost.
- No live payment processor (e.g., Razorpay/Stripe) is configured; demo orders use the clearly labeled development payment simulator (disabled by default in production unless `ALLOW_DEV_PAYMENT_SIMULATOR=true`).
- Delivery reminders and status notifications are persisted in-app / SSE (not real push notifications or SMS/email).
- Rate limiting, chat conversation state cache, MCP session map, and SSE `EventEmitter` are in-memory per process; run a single Render instance for hackathon deployment, or add Redis before horizontal scaling.
- Prisma migration `0001_init/migration.sql` is validated offline against the PostgreSQL schema; live execution against Neon PostgreSQL requires your `DATABASE_URL` and `DIRECT_URL`.
- Real MCP Inspector / Claude Desktop / Cursor app GUIs were not launched in this headless environment; Streamable HTTP was validated using `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport`.
- Intents #15 and #29 (`"chicken biryani for two"` in Delhi and Pune) fail honestly because the supplied `twiggy_genie_v1` dataset contains 0 Chicken Biryani dishes in those cities (Hyderabad: 24, Chennai: 26, Mumbai: 23).
