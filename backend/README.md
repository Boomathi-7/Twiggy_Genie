# Twiggy Genie backend

TypeScript/Express API using Prisma and SQLite. Restaurant descriptions are stored and returned as untrusted data; they are never interpreted as instructions.

## Run locally

From `backend/`, copy `backend/.env.example` to `backend/.env`, then run:

```sh
npm install
npm run dev
```

`npm run dev` generates the Prisma client, synchronizes the SQLite schema, seeds the dataset idempotently, and starts the watcher. A matching `.env.example` is also provided at the repository root. The SQLite database is local to the backend's working directory.

## Authentication

Development tokens last 30 days by default; production deployments should configure an appropriate `TOKEN_TTL` and `FRONTEND_ORIGIN`. Login/register set an HttpOnly session cookie, so the frontend can restore a session after a refresh; bearer tokens remain supported for API/MCP clients. `POST /api/auth/logout` clears the session cookie.

`POST /api/auth/register` and `/api/auth/login` issue account tokens. Registration accepts a display name; older accounts can add or update it with `PATCH /api/profile`. `GET /api/profile` returns the name and profile, using a readable email username when an existing account has no name. Profile routes also read and update the authenticated user's address, diet, allergens, city, and default budget. Send the token as `Authorization: Bearer <token>`. `POST /api/eval/token` creates disposable evaluation identities.

## API

The frontend saves active group-order context per account, restores it after refresh, and polls the backend while the group panel is open so owners and contributors see shared-cart changes.

- `GET /api/restaurants`, `GET /api/restaurants/:id`, `GET /api/restaurants/:id/menu`, `GET /api/dishes/search`
- Dish search filters: `cuisine`, `vegetarian`, `minPrice`, `maxPrice`, `minRating`, and `maxEtaMinutes`. `GET /api/suggestions` uses eligible successful orders from the user's history, with similar-time orders ranked first.
- `GET /api/conversations` lists the authenticated user's recent chats; `GET /api/conversations/:id` loads an owned transcript. Chat requests create or append conversations using the optional `conversationId` field; transcript messages and client-side assistant updates are saved in the database.
- `POST /api/cart`, `GET /api/cart`, cart item `POST`/`PUT`/`DELETE` at `/api/cart/items`
- Group orders: `POST /api/group-carts`, `POST /api/group-carts/join`, `GET /api/group-carts/:shareToken`, and `POST /api/group-carts/:shareToken/items`. Invitation tokens expire after 24 hours; only the owner or joined members can view or edit the shared cart.
- `POST /api/cart/preview` issues a user-bound 10-minute confirmation. `POST /api/payments/intent` creates a payment attempt and requires `confirmOver2000: true` when the preview total exceeds ₹2,000. `POST /api/payments/verify` creates the order only after backend verification.
- Legacy direct creation routes (`POST /api/orders` and `/api/orders/place`) reject unpaid order creation with `409 PAYMENT_REQUIRED`.
- `GET /api/orders`, `/api/orders/active`, `/api/orders/history`, `/api/orders/:id`, `/api/orders/:id/track`, and `/api/orders/:id/events` are ownership-scoped. `POST /api/orders/:id/cancel` cancels eligible orders.
- `GET /api/notifications` returns persisted notification history and unread count; `PATCH /api/notifications/:id/read` marks an owned notification as read.
- MCP Streamable HTTP: authenticated `POST`, `GET`, and `DELETE /mcp`. Initialize with an MCP JSON-RPC `initialize` request, then send the returned `Mcp-Session-Id` on later requests. Each session is bound to the bearer-token user.

There is no live payment provider configured. Outside production, the UI offers a clearly labelled development payment simulator that does not charge money; it is disabled when `NODE_ENV=production`. After payment succeeds, a backend worker advances persisted orders through the lifecycle using each order's preparation and travel estimate. Valid transitions are persisted, notified, and pushed to open SSE tracking streams. An external restaurant/courier lifecycle can also POST `{ "orderId": "...", "status": "ACCEPTED" }` to `/webhooks/order-status`, signed as `sha256=<hex HMAC-SHA256 of the exact JSON request body>` in `x-order-status-signature`.

The backend starts a persistent-database reminder worker on startup. It schedules the reminder for each paid order at its calculated ETA minus two minutes, and records sent/skipped state to prevent duplicates across restarts. Schema changes are synchronized with `prisma db push`; there is no checked-in migration history in this project.

Orders with `PENDING` payment are hidden from My Orders after 30 minutes based on their creation time; the order records are retained in the database. The UI updates the expiry while it is open, and the API applies the same cutoff on each list request.

## Docker

From the repository root, build with `docker build -f backend/Dockerfile -t twiggy-genie-backend .`. Run with `docker run --rm -p 3000:3000 -e JWT_SECRET="<long-random-secret>" twiggy-genie-backend`.

## Tests

With dependencies installed and `DATABASE_URL` configured, run `npm test` from `backend/`.
