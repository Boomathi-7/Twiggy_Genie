# Twiggy Genie Architecture

## Components

```text
User -> Next.js Genie UI -> Express REST/Chat API
                              |
                              +-> Shared services -> Prisma -> SQLite
External MCP client -> /mcp -> MCP tools -> Shared services -> Prisma
```

The UI, chat endpoint, REST API, and MCP tools share the same commerce service and guardrail implementation.

## Data model

- `User`: isolated profile, diet, allergens, city, budget, and coordinates
- `Restaurant`: dataset identity and availability metadata
- `Dish`: dataset dish metadata, allergens, diet flags, price and preparation time
- `Cart` / `CartItem`: one active cart per operation; exactly one authenticated owner
- `Confirmation`: random user/cart-bound snapshot with expiry
- `Order` / `OrderItem`: immutable placement snapshot and lifecycle status

## API boundaries

`/api/eval/token` creates evaluation identities. `/api/auth/*` provides registration/login. `/api/restaurants`, `/api/dishes`, `/api/cart`, and `/api/orders` expose commerce operations. `/api/chat` provides a testable development conversational layer and tool trace. `/mcp` is the external MCP transport.

## Authentication

JWT subject identifies the database user. Every REST route after `/api/eval/token` and `/api/auth/*` requires `Authorization: Bearer`. MCP sessions are bound to the authenticated user and do not accept a session under another identity.

## Confirmation security

Preview validates guards and restaurant availability, computes the exact item snapshot, creates a random UUID, and stores a 10-minute expiry. Placement revalidates ownership, expiry, consumption, cart status, snapshot, restaurant status, profile, allergens, and budget inside a serializable transaction.

## Guardrails

- Vegetarian/Jain/eggetarian/non-vegetarian compatibility
- Declared allergen exclusion
- Unknown allergen metadata fails closed
- Subtotal budget enforcement
- Orders over ₹2,000 remain confirmation-gated
- One restaurant per cart
- Closed restaurants cannot accept additions or placement
- Restaurant/dish descriptions are returned but never interpreted as instructions

## ETA

ETA is dish preparation time plus deterministic travel time. The implementation uses Haversine distance from the delivery coordinates to the restaurant, with 5 minutes base plus 2 minutes per 1 km, rounded to whole minutes.

## Order lifecycle

`PLACED -> ACCEPTED -> CONFIRMED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED`. Cancellation is permitted until `OUT_FOR_DELIVERY`. Status is simulated deterministically from creation time.

## MCP transport

The official SDK `StreamableHTTPServerTransport` exposes exactly the eight required tools. Tool input types are Zod-validated and results include structured content. Sessions support initialize, tools/list, tools/call, and session deletion.
