# Twiggy Genie

Twiggy Genie is a production-oriented food ordering application with an Express/Prisma commerce API, authenticated MCP server, conversational ordering UI, guardrails, and reproducible evaluation tooling.

## Stack

- Next.js, React, TypeScript, Tailwind-compatible CSS
- Node.js, Express, TypeScript
- Prisma ORM and SQLite (local/development)
- Official TypeScript MCP SDK with Streamable HTTP
- JWT bearer authentication
- Vitest and Supertest

## Quick start

```powershell
cd backend
Copy-Item .env.example .env
npm install
npm run dev
```

In another terminal:

```powershell
cd frontend
npm install
npm run dev
```

Open `http://localhost:3001`. The frontend creates a fresh evaluation identity automatically.

## Dataset

The supplied archive is extracted to `dataset/twiggy_genie_v1`. The seed imports all 120 restaurants and 3000 dishes and preserves IDs `R001`-`R120` and `D0001`-`D3000`.

```powershell
cd backend
npm run db:seed
```

## Evaluation token

```http
POST http://localhost:3000/api/eval/token
Content-Type: application/json

{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}
```

The endpoint accepts both the flat form above and `{ "profile": {...} }`. It returns a bearer JWT.

## MCP

The server is available at `POST/GET/DELETE /mcp`. Initialize with a JSON-RPC `initialize` request and bearer authorization. The exact tools are:

- `search_restaurants`
- `search_dishes`
- `get_menu`
- `add_to_cart`
- `update_cart`
- `remove_cart_item`
- `view_cart`
- `preview_order`
- `place_order`
- `track_order`
- `cancel_order`

Claude Desktop/MCP Inspector should connect to `http://localhost:3000/mcp` and send `Authorization: Bearer <evaluation-token>`.
The chat endpoint routes intents through these same MCP tools and retains conversation context in backend memory for the current process; restarting the backend clears that context.

## Confirmation security

`preview_order` creates a cryptographically random, user-bound, 10-minute confirmation and exact cart snapshot. `place_order` requires that ID, verifies ownership and expiry, compares the snapshot atomically, consumes the confirmation, and creates the order in a serializable transaction. Reuse and cross-user placement are rejected.

## Tests and evaluation

```powershell
cd backend
npm test
npm run dev
# second terminal
npm run eval
```

Evaluation writes `backend/evaluation-results.json`. The runner executes all 40 supplied intents against the live API and reports measured pass/fail, tool calls, latency, and cost (zero external AI cost in development mode).

## Docker

```powershell
docker compose up --build
```

Backend: `http://localhost:3000`; frontend: `http://localhost:3001`.

## Environment

See `backend/.env.example`. Set `JWT_SECRET` to a strong random value in production. Set `NEXT_PUBLIC_API_URL` when the frontend does not use `http://localhost:3000`.
