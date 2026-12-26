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

`POST /api/eval/token` accepts `{ "profile": { "diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 1200 } }` and creates a fresh user. Send its token as `Authorization: Bearer <token>`. `POST /api/auth/register` and `/api/auth/login` are also available.

## API

- `GET /api/restaurants`, `GET /api/restaurants/:id`, `GET /api/restaurants/:id/menu`, `GET /api/dishes/search`
- `POST /api/cart`, `GET /api/cart`, cart item `POST`/`PUT`/`DELETE` at `/api/cart/items`
- `POST /api/cart/preview` issues a user-bound 10-minute confirmation; `POST /api/orders` consumes it atomically.
- `GET /api/orders/:id[/track]`, `POST /api/orders/:id/cancel`
- MCP Streamable HTTP: authenticated `POST`, `GET`, and `DELETE /mcp`. Initialize with an MCP JSON-RPC `initialize` request, then send the returned `Mcp-Session-Id` on later requests. Each session is bound to the bearer-token user.

The order simulator advances deterministically from `PLACED` to `CONFIRMED` (5 seconds), `PREPARING` (20 seconds), `OUT_FOR_DELIVERY` (40 seconds), and `DELIVERED` (60 seconds) after creation. Cancellation is available before `OUT_FOR_DELIVERY`.

## Docker

From the repository root, build with `docker build -f backend/Dockerfile -t twiggy-genie-backend .`. Run with `docker run --rm -p 3000:3000 -e JWT_SECRET="<long-random-secret>" twiggy-genie-backend`.

## Tests

With dependencies installed and `DATABASE_URL` configured, run `npm test` from `backend/`.
