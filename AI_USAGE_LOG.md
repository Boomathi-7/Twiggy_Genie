# AI Usage Log — Twiggy Genie

This document accurately records the role of AI tools in developing, auditing, testing, and preparing Twiggy Genie.

## 1. Runtime AI / Assistant Behavior in the Product

- **No external paid LLM API is used at runtime.**
- The conversational assistant in `backend/src/agent.ts` is a **deterministic, rule-based agent** that:
  - Classifies intents (including English and common Hinglish phrasings).
  - Preserves multi-turn context (restaurant/dish ordinals, quantity edits, order disambiguation).
  - Calls real backend MCP tools via `@modelcontextprotocol/sdk` (`InMemoryTransport`) against live database state.
  - Enforces confirmation before order placement and highlights the ₹2,000 high-value confirmation threshold.
  - Blocks direct prompt-injection patterns and treats untrusted restaurant descriptions strictly as data.
- Runtime AI/LLM API cost measured during the 40-intent evaluation: **$0.00**.

## 2. AI-Assisted Engineering, QA & Deployment Preparation

AI coding assistance (Google Antigravity) was used under developer direction to:

1. **Repository & Requirements Audit:** Map existing modules against M1–M6 and G1–G3 requirements, inspect the `dataset/twiggy_genie_v1` dataset integrity (120 restaurants, 3,000 dishes, 40 intents, 9 closed restaurants, 6 prompt-injection descriptions), and identify P0/P1 defects.
2. **Defect Fixes & Hardening:**
   - Fixed partial `PATCH /api/profile` resetting existing dietary/allergen preferences.
   - Added allergen alias normalization (`peanuts` → `peanut`, `milk` → `dairy`, etc.) in `backend/src/guardrails.ts`.
   - Fixed `authMiddleware` so invalid explicit `Authorization` headers fail closed instead of falling back to session cookies.
   - Wrapped cart writes in serializable transactions with `P2034` retry handling and passed transaction client `tx` inside `verifyDevelopmentPayment`.
   - Added restaurant search filters (`vegetarian`, `minRating`, `maxPriceBand`, `maxEtaMinutes`) and computed distance + prep ETAs.
   - Added security headers, configurable per-IP rate limiting, malformed JSON handling, `DELETE /api/cart`, `quantity: 0` removal, MCP CORS `Mcp-Session-Id` exposure, and bounded in-memory caches.
   - Fixed frontend `signOut()` state clearing, resolved all 5 ESLint `react-hooks/set-state-in-effect` errors, removed hardcoded cart ETA, and rendered clickable restaurant cards.
   - Fixed agent dish-query parsing (`chicken biryani`, `paneer biryanis`, allergy stopword stripping, ₹2,000 multi-portion warning).
3. **PostgreSQL Migration Preparation:** Preserved `backend/prisma/schema.sqlite.prisma` for local SQLite testing, switched `backend/prisma/schema.prisma` to `postgresql` with `DIRECT_URL`, added case-insensitive search helpers (`ciContains`/`ciEquals`) for PostgreSQL parity, and generated checked-in migration SQL under `backend/prisma/migrations/0001_init/migration.sql`.
4. **Testing & Verification:** Authored `backend/tests/security-and-edge-cases.test.ts` (including real `@modelcontextprotocol/sdk` `StreamableHTTPClientTransport` integration tests), upgraded `backend/scripts/eval.ts` to verify resulting backend cart/order state, and executed builds, lint, tests, and the 40-intent evaluation suite.
5. **Documentation & Container Config:** Updated `README.md`, `ARCHITECTURE.md`, `TEST_REPORT.md`, `DEPLOYMENT.md`, `.env.example` templates, `backend/Dockerfile`, `frontend/Dockerfile`, and `docker-compose.yml`.

All reported test results, evaluation metrics, and build outputs reflect commands actually executed in this environment. Where live PostgreSQL, Playwright, or cloud credentials were unavailable, those items are explicitly marked `BLOCKED` or pending manual execution.
