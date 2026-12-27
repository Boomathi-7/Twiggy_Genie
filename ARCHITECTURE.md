# Twiggy Genie Architecture

## System Overview

```mermaid
flowchart LR
  User["User (Web Browser)"] --> Next["Next.js Frontend (Vercel)"]
  Next -->|REST + SSE + Cookies/Bearer| Express["Express Commerce & Chat API (Render)"]
  ExtMCP["MCP Clients (Inspector / Claude / Cursor)"] -->|Streamable HTTP + Bearer /mcp| MCP["MCP Server (@modelcontextprotocol/sdk)"]
  MCP --> Services["Shared Commerce & Guardrail Services"]
  Express --> Agent["Conversational Agent (agent.ts)"]
  Agent -->|InMemoryTransport MCP callTool| MCP
  Express --> Services
  Services --> Prisma["Prisma ORM"]
  Prisma --> DB[("SQLite (local) / Neon PostgreSQL (prod)")]
  Workers["Background Workers (Lifecycle + Reminders)"] --> Prisma
  Workers --> Events["In-Process EventEmitter (SSE)"]
  Events --> Next
```

All four entry points — Web UI REST API, Chat Agent, Group Orders, and External MCP clients — converge on the same backend commerce services (`services.ts`) and code-level guardrails (`guardrails.ts`).

## Data Model

- `User`: isolated profile (`diet`, `allergens`, `city`, `address`, `budget`, `lat`/`lng`), `passwordHash`
- `ChatConversation` / `ChatMessage`: persistent per-user conversation transcripts and tool names
- `Restaurant`: dataset ID (`R001`–`R120`), coordinates, rating, open hours, `isOpen`, `priceBand`, untrusted `description`
- `Dish`: dataset ID (`D0001`–`D3000`), `vegType`, `jainFriendly`, `spiceLevel`, `allergens`, `price`, `prepMinutes`, `rating`
- `Cart` / `CartItem`: owner-scoped active cart, single-restaurant invariant
- `GroupCart` / `GroupCartMember`: 24-hour tokenized shared carts enforcing all members' restrictions
- `Confirmation`: cryptographically random UUID, user-bound, 10-minute expiry, exact cart/price snapshot
- `Payment`: payment attempt state (`PENDING`, `SUCCEEDED`, `FAILED`) linked to `Confirmation` and `Order`
- `Order` / `OrderItem` / `OrderStatusHistory`: immutable order snapshot and persisted lifecycle transitions
- `DeliveryReminder`: unique per order, scheduled at `estimatedDeliveryAt - 2 min`, atomic claim prevents duplicates
- `Notification`: persisted per-user notifications with unique `(orderId, type)` deduplication

## Authentication & Session Flow

- `POST /api/auth/register` hashes passwords with `bcryptjs` (cost 12) and persists a unique email.
- `POST /api/auth/login` verifies credentials and issues a signed JWT plus an `HttpOnly` cookie (`SameSite=none; Secure` in cross-origin HTTPS production).
- `authMiddleware` strictly validates an explicit `Authorization: Bearer <token>` header when present (never falling back to cookies when a tampered bearer header is sent). Without an `Authorization` header, it validates the `twiggy_session` cookie.
- `PATCH /api/profile` performs true partial updates merged over the persisted user record so existing `diet`/`allergens`/`city` values are never accidentally reset.

## Order Confirmation & Payment Flow

1. User builds cart (validated against diet, allergen, budget, restaurant-open, and single-restaurant rules inside a serializable transaction).
2. `preview_order` / `POST /api/cart/preview` revalidates all rules, computes ETA from dish prep + Haversine travel time, saves an exact item/price snapshot, and issues a random 10-minute `confirmationId`.
3. If `total > ₹2,000`, `confirmationThreshold: true` is returned and `confirmOver2000: true` is required before payment intent creation.
4. `place_order` / `create_payment_intent` validates ownership, expiry, unused state, cart snapshot, price changes, restaurant availability, diet, allergens, and budget, and creates a `PENDING` payment intent.
5. `POST /api/payments/verify` atomically consumes the confirmation, revalidates everything inside a serializable Prisma transaction (passing `tx` to all lookups), creates exactly one `Order`, marks the cart `ORDERED`, records `PLACED` history, schedules the ETA-minus-2-minute reminder, and creates the confirmation notification.
6. Direct unpaid order creation (`POST /api/orders`, `POST /api/orders/place`) always returns `409 PAYMENT_REQUIRED`.

## Guardrail Enforcement (Code-Level)

- Diet enforcement (`veg`, `egg`/`eggetarian`, `jain`, `nonveg`) on search, menu, cart add/update, group cart join/add, preview, and checkout.
- Allergen alias normalization (`peanuts` → `peanut`, `tree nuts` → `tree_nut`, `milk` → `dairy`, `eggs` → `egg`, `prawns` → `shellfish`, `soya` → `soy`, `wheat` → `gluten`).
- Fail-closed behavior when allergen metadata is missing or unparseable (`UNKNOWN_ALLERGENS`).
- Budget enforcement on cart and preview, plus explicit ₹2,000 high-value confirmation gate on backend.
- Restaurant closure enforcement at add, update, preview, payment intent, and payment verification.
- Single-restaurant cart enforcement inside serializable transactions.
- Prompt injection mitigation: untrusted restaurant descriptions are never executed as instructions; direct injection phrases are blocked before intent routing.

## Order Lifecycle & ETA

- **ETA formula:** `max(dish.prepMinutes) + ceil((haversineKm / 25 km/h) * 60)` using restaurant coordinates and user delivery coordinates (falling back to city center).
- **Lifecycle:** `PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED` (legacy `CONFIRMED` accepted alongside `ACCEPTED`). Cancellation permitted prior to `OUT_FOR_DELIVERY`.
- **Real-time updates:** Server-Sent Events at `GET /api/orders/:id/events`, backed by persisted DB state and HMAC-signed optional webhook `POST /webhooks/order-status`.

## MCP Transport

- Official `@modelcontextprotocol/sdk` `StreamableHTTPServerTransport` mounted at `POST / GET / DELETE /mcp`.
- Per-session bearer authentication binding each `Mcp-Session-Id` strictly to its owner `userId`.
- Idle TTL (60 min) and cap (500 sessions) prevent memory leaks.
- All 18 tools use Zod input schemas, structured output schemas, and shared backend services.
- CORS exposes `Mcp-Session-Id` for browser-based MCP Inspector compatibility.

## Tradeoffs & Production Considerations

- **PostgreSQL & SQLite dual schema:** `backend/prisma/schema.prisma` targets PostgreSQL (`DATABASE_URL` + `DIRECT_URL`) with checked-in migration `backend/prisma/migrations/0001_init/migration.sql` for Neon production deployment. `backend/prisma/schema.sqlite.prisma` is preserved for zero-config local SQLite testing (`npm run test:sqlite`). `backend/src/db.ts` provides `ciContains`/`ciEquals` (using `mode: "insensitive"` on PostgreSQL for SQLite case-insensitivity parity) and `withSerializableRetry` (retrying Prisma `P2034` write conflicts up to 3 times).
- **Database resilience:** `app.ts` maps Prisma initialization/connection errors (`P1001`, `P1002`, `P1008`, `P1017`) to safe `503 DATABASE_UNAVAILABLE` responses without leaking credentials or stack traces; `/health` checks `SELECT 1`.
- **In-memory state:** Rate limiter buckets, conversation context cache (capped at 500 entries), MCP sessions (capped at 500 with 60m TTL), and `orderEvents` EventEmitter (`setMaxListeners(0)`) are process-local. Multi-instance horizontal scaling requires Redis.
- **Background workers:** `orderLifecycle` and `deliveryReminders` poll the DB safely with atomic claims/transitions (idempotent across restarts), suitable for a single Render instance or dedicated background worker.
- **Deterministic rule-based agent:** Reliable, auditable, fast (~259 ms incl. HTTP/DB roundtrip), and $0.00 cost with zero hallucination risk, trading off open-ended generative phrasing compared to a hosted LLM.
