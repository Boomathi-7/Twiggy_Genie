# Twiggy Genie — Production Deployment Guide (Neon + Render + Vercel)

This guide uses the exact repository structure, `package.json` scripts, and environment variables in this repo. No cloud resources are created automatically — follow these steps when you are ready to deploy.

## Architecture

- **Database:** Neon PostgreSQL (`DATABASE_URL` pooled + `DIRECT_URL` unpooled for migrations)
- **Backend + Remote MCP Server:** Render Web Service (`backend/`, exposing REST API, SSE streams, and Streamable HTTP MCP at `/mcp`)
- **Frontend:** Vercel (`frontend/`, Next.js 16)

---

## 1. Create a Neon PostgreSQL Database

1. Sign in to [Neon](https://neon.tech) and create a new project (e.g., `twiggy-genie`).
2. Create a database named `twiggy_genie` (or use `neondb`).
3. From the Neon dashboard **Connection Details**, copy **both** URLs:
   - **Pooled connection string** (hostname contains `-pooler`, append `?sslmode=require`) → use as `DATABASE_URL`
   - **Direct connection string** (unpooled, hostname without `-pooler`, append `?sslmode=require`) → use as `DIRECT_URL`

> **Why both?** `backend/prisma/schema.prisma` sets `url = env("DATABASE_URL")` and `directUrl = env("DIRECT_URL")`. Runtime queries use PgBouncer pooling safely, while Prisma migrations run over the direct unpooled connection.

---

## 2. Run Prisma Migrations & Seed Safely

From your workstation (or inside Render's pre-deploy / start command), using the Neon connection strings:

```powershell
cd backend
$env:DATABASE_URL="postgresql://USER:PASSWORD@HOST-pooler.REGION.aws.neon.tech/twiggy_genie?sslmode=require"
$env:DIRECT_URL="postgresql://USER:PASSWORD@HOST.REGION.aws.neon.tech/twiggy_genie?sslmode=require"
npx prisma migrate deploy
npm run db:seed
```

- `npx prisma migrate deploy` applies the checked-in PostgreSQL migration `backend/prisma/migrations/0001_init/migration.sql` (never use unreviewed `prisma db push` in production).
- `npm run db:seed` upserts all **120 restaurants** (`R001`–`R120`) and **3,000 dishes** (`D0001`–`D3000`) idempotently and never deletes user accounts or orders.

---

## 3. Deploy the Backend & MCP Server to Render

1. Push this repository to GitHub.
2. In Render, click **New → Web Service** and connect the repository.
3. Choose **one** of these deployment options:

### Option A — Docker (recommended, ensures `dataset/` is included for seeding)
- **Root Directory:** *(leave blank — repo root)*
- **Dockerfile Path:** `backend/Dockerfile`
- **Health Check Path:** `/health`
- **Instances:** `1` (required until in-memory rate limits, chat state cache, MCP session map, and SSE `EventEmitter` are migrated to Redis)
- The container entrypoint automatically runs:
  `npx prisma migrate deploy && npm run db:seed && npm start`

### Option B — Native Node.js Web Service
> **Important:** `prisma/seed.ts` reads `../../dataset/twiggy_genie_v1` relative to `dist/prisma/seed.js`, so if you use a native service with Root Directory `backend`, run seeding from a checkout that contains the top-level `dataset/` folder (or use Option A Docker, which copies `dataset` into `/app/dataset`).
- **Root Directory:** `backend`
- **Build Command:** `npm ci && npx prisma generate && npm run build`
- **Start Command:** `npx prisma migrate deploy && npm start`
- **Health Check Path:** `/health`

### Required Render Environment Variables

Generate strong secrets (e.g., `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`):

| Variable | Example / Value | Notes |
| --- | --- | --- |
| `NODE_ENV` | `production` | Enforces strong `JWT_SECRET` (≥ 32 chars), Secure cookies, HSTS, disables demo payment simulator by default |
| `DATABASE_URL` | `postgresql://...-pooler.../twiggy_genie?sslmode=require` | Neon pooled URL |
| `DIRECT_URL` | `postgresql://.../twiggy_genie?sslmode=require` | Neon unpooled URL for migrations |
| `JWT_SECRET` | `<48-byte random string>` | **Required** ≥ 32 chars; placeholder strings crash startup in prod |
| `ORDER_STATUS_WEBHOOK_SECRET` | `<48-byte random string>` | HMAC-SHA256 secret for `POST /webhooks/order-status` |
| `HOST` | `0.0.0.0` | Required so Render routes traffic properly |
| `TOKEN_TTL` | `2h` | Recommended production JWT lifetime |
| `FRONTEND_ORIGIN` | `https://YOUR-APP.vercel.app` | Comma-separated allowed CORS origins (no trailing slash) |
| `COOKIE_SAME_SITE` | `none` | Required for cross-origin HTTPS cookies (Vercel ↔ Render) |
| `ALLOW_EVAL_TOKEN` | `true` or `false` | Set `false` if you do not want public `/api/eval/token` minting |
| `ALLOW_DEV_PAYMENT_SIMULATOR` | `false` | Keep `false` in real production; set `true` **only** for a clearly labeled no-charge hackathon demo |
| `AUTH_RATE_LIMIT_MAX` | `60` | Per-IP requests/min on auth endpoints |
| `RATE_LIMIT_MAX` | `300` | Per-IP requests/min on API endpoints |

*(Render injects `PORT` automatically; `backend/src/index.ts` reads `process.env.PORT`.)*

---

## 4. Deploy the Frontend to Vercel

1. In Vercel, click **Add New → Project** and select this GitHub repository.
2. Configure:
   - **Root Directory:** `frontend`
   - **Framework Preset:** Next.js
   - **Build Command:** `npm run build`
   - **Install Command:** `npm ci`
3. Set Environment Variable:
   - `NEXT_PUBLIC_API_URL` = `https://YOUR-RENDER-BACKEND.onrender.com` *(no trailing slash)*
4. Deploy.
5. After Vercel assigns your production URL (`https://YOUR-APP.vercel.app`), update `FRONTEND_ORIGIN` on Render to match it exactly (comma-separate preview URLs if needed) and redeploy Render if changed.

---

## 5. Verify the Deployed Application (Smoke Test)

1. Check backend health:
   ```powershell
   curl https://YOUR-RENDER-BACKEND.onrender.com/health
   # Expect: {"status":"ok","database":"connected"}
   ```
2. Open `https://YOUR-APP.vercel.app`:
   - Register a new account and refresh to confirm session persistence.
   - Update Profile (diet, allergens, budget, delivery address).
   - Search restaurants and verify computed ETAs and open/closed status.
   - View a menu, add allowed items, verify incompatible diet/allergen dish rejection.
   - Preview order and confirm cart/confirmation safeguards.
   - If `ALLOW_DEV_PAYMENT_SIMULATOR=true`, run a simulated payment (no real charge), verify tracking SSE updates on **My Orders**, and check notifications.
3. Run the 40-intent evaluation runner safely against the deployed API (only if `ALLOW_EVAL_TOKEN=true`):
   ```powershell
   cd backend
   $env:TWIGGY_API_URL="https://YOUR-RENDER-BACKEND.onrender.com"
   npm run eval
   ```

---

## 6. Test the Public MCP Endpoint (`/mcp`)

Use MCP Inspector, Claude Desktop, or Cursor with a valid JWT bearer token:

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://YOUR-RENDER-BACKEND.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_JWT_TOKEN"
      }
    }
  }
}
```

Verify:
- Unauthenticated `POST /mcp` returns `401`.
- Authenticated `initialize` returns `Mcp-Session-Id` header (exposed via CORS).
- `tools/list` returns all 18 tools including `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`.
- `place_order` rejects missing/invalid/expired/reused/cross-user confirmation IDs.

---

## 7. Local SQLite Development & Testing

Local SQLite development and testing remain preserved without touching production PostgreSQL:

```powershell
cd backend
# Ensure backend/.env has DATABASE_URL="file:./dev.db"
npm run test:sqlite
# Restore the PostgreSQL Prisma Client afterward:
npx prisma generate
```

*(Or run PostgreSQL locally via `docker compose up --build`, which starts `postgres:16-alpine` with healthchecks.)*
