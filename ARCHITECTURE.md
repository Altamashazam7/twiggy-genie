# Twiggy Genie architecture

## System boundary

The Genie web agent and external MCP clients use one ordering boundary: authenticated Streamable HTTP at `/mcp`. MCP tools and authenticated REST routes both invoke the same commerce service functions; Genie chat does not use a private database or REST ordering path.

```mermaid
flowchart LR
  subgraph External["External MCP clients"]
    Claude["Claude Desktop"]
    Cursor["Cursor"]
    Inspector["MCP Inspector"]
    Grader["Hidden grader"]
  end

  subgraph Web["Genie web app"]
    Browser["Browser workspace"]
    Chat["Next.js /api/chat"]
    Browser --> Chat
  end

  MCP["/mcp<br/>Streamable HTTP + Bearer auth"]
  Claude --> MCP
  Cursor --> MCP
  Inspector --> MCP
  Grader --> MCP
  Chat -->|"MCP Client + user Authorization header"| MCP

  subgraph Server["apps/server"]
    Tools["MCP tool adapter"]
    Services["Shared services<br/>commerce.ts · guardrails.ts · eta.ts"]
    Pool["pg.Pool"]
    Tools --> Services
    Services --> Pool
    Rest["Authenticated REST adapters"] --> Services
  end

  MCP --> Tools
  Pool --> Neon[("Neon PostgreSQL")]
```

`/api/chat` obtains the logged-in user’s bearer token from its request, discovers tools from `/mcp`, maps their schemas to Gemini function declarations, and sends tool calls back through that same endpoint. External clients call `/mcp` directly. REST remains available for profile, cart/UI reads, and non-agent clients, but it is not a chat-ordering shortcut.

## Runtime and authentication

- `apps/server` is an Express API. `requireAuth` accepts either a signed user JWT or an opaque evaluation bearer token.
- Evaluation tokens are returned once by `POST /api/eval/token`; only their SHA-256 hashes are stored in `api_tokens`.
- `/mcp` is stateless Streamable HTTP. The server creates a request-scoped MCP server and transport for each authenticated POST; there is no sticky in-memory session requirement. `GET` and `DELETE` return 405.
- `apps/web` stores the user token client-side and sends it in the `Authorization` header to `/api/chat` and authenticated REST calls. The server-side chat route uses it when creating its MCP client transport.
- Database connection configuration is centralized in `src/db/pool.ts`; non-local PostgreSQL connections use TLS. Idle client errors are logged, and connection/pool limits are explicit.

## Data model

Prices, budgets, taxes, fees, and totals are integer **paise** throughout storage and commerce calculations (`₹1 = 100 paise`). User-entered rupee amounts are converted at API boundaries. Do not introduce floating-point price/budget storage.

| Table | Role and key relationships |
| --- | --- |
| `users` | User identity, nullable email/password hash for evaluation users, profile, diet/allergens, default budget in paise, and creation time. |
| `restaurants` | Restaurant identity, city/cuisine, catalog description, coordinates, open state, preparation time, and delivery fee in paise. |
| `menu_items` | Restaurant-owned dishes, diet/Jain/spice/availability attributes, integer `price_paise`, and nullable `allergens`. `NULL` means unknown and is blocked by fail-closed safety checks. |
| `carts` | One cart per user, one restaurant at a time, current `restaurant_id`, monotonically incremented `version`, and update time. |
| `cart_items` | Cart-to-menu-item lines with positive integer quantity and one row per item in a cart. |
| `order_confirmations` | User-bound preview record: `cart_version`, `total_paise`, high-value confirmation fields, `expires_at`, and nullable `used_at`. |
| `orders` | Placed order, unique `confirmation_id`, lifecycle status, paise subtotal/tax/delivery/total, and timestamps. |
| `order_items` | Order lines with name and paise price snapshots so later catalog edits do not rewrite the receipt. |
| `order_events` | Append-only status transition timeline with optional note and event time. |
| `api_tokens` | Opaque token hash (`token_hash` is SHA-256), user relationship, label, expiry, and creation time. Raw evaluation tokens are not stored. |

`schema.sql` enables `pgcrypto` for UUID defaults. Foreign keys cascade user/cart/order cleanup where specified; menu rows reference their restaurant and order items reference their catalog item.

## Safety and order confirmation

### Guardrails

Diet hierarchy, restaurant-open state, item availability, and allergen intersections are enforced in code by shared guardrails and the commerce service. A null or absent allergen list fails closed with `ALLERGEN_DATA_MISSING`; matching user allergens block the item. Catalog descriptions are sanitized for control characters and flagged when they resemble prompt injection, but are retained as untrusted data for testing.

The same service layer powers both MCP tool handlers and REST routes, which keeps pricing and safety decisions consistent. MCP tool failures return structured error codes instead of relying on the model to infer whether an action was blocked.

### `confirmation_id` lifecycle (code-enforced)

1. `preview_order` locks/reads the cart in a transaction, revalidates the restaurant and all lines, calculates a paise breakdown, and stores a confirmation bound to the authenticated user, current cart version, and exact total. It expires after 10 minutes.
2. The confirmation marks whether the total exceeds `HIGH_VALUE_THRESHOLD_PAISE` (₹2,000).
3. `place_order` starts a transaction and selects the confirmation `FOR UPDATE`. It verifies ownership, unused state, expiry, unchanged cart version, unchanged total, and any required high-value confirmation.
4. Before committing, it rechecks restaurant/item safety, sets `used_at`, creates the order plus item snapshots and the initial event, clears cart lines, and increments the cart version.
5. A reused, expired, foreign, or stale confirmation is rejected. Cart mutations increment the version, invalidating earlier previews.

These conditions live in the commerce transaction (and the chat route adds a later-turn explicit-confirmation gate) because a prompt is guidance, not an authorization or concurrency boundary. MCP clients cannot bypass the service checks by asking the model to place an order with a made-up ID.

## Genie agent: ask vs. act

```mermaid
flowchart TD
  Turn["User turn + profile/history"] --> Clear{"Request actionable and sufficiently clear?"}
  Clear -- "No" --> Ask["Ask exactly one short clarifying question"]
  Ask --> UserAnswer["Wait for the user's next turn"]
  UserAnswer --> Turn
  Clear -- "Yes" --> Search["Search restaurants via MCP"]
  Search --> Inspect["Inspect a suitable menu via MCP"]
  Inspect --> Safe{"Server says item is safe and available?"}
  Safe -- "No" --> Alternatives["Offer closest safe options or clarify once"]
  Safe -- "Yes" --> Add["Add to cart via MCP"]
  Add --> Preview["Immediately preview cart in the same turn"]
  Preview --> Breakdown["Show subtotal, GST, delivery, total, and budget"]
  Breakdown --> High{"Total > ₹2,000?"}
  High -- "Yes" --> Second["Ask for a separate high-value confirmation"]
  High -- "No" --> Confirm["Wait for explicit confirmation in a later turn"]
  Second --> Confirm
  Confirm --> Place["Place only with valid confirmation_id"]
```

The LLM chooses conversational actions, but the server owns authoritative safety, price, cart-version, expiry, ownership, and confirmation validation. `preview_order` is required after a successful cart addition; `place_order` is not called in the same turn as the preview.

## Deliberate trade-offs

| Choice | Reason and consequence |
| --- | --- |
| Stateless Streamable HTTP rather than sticky MCP sessions | Request-scoped transports avoid session affinity and retained per-user server state, which is simpler for remote clients and horizontally routed requests. Each POST still carries bearer authentication. |
| Buffer Gemini stream chunks before emitting or acting | A transient failure can retry the entire generation without duplicating already-emitted text or executing a partial tool-call batch. Text events are emitted after that generation succeeds, so retries trade some token-by-token immediacy for replay safety. |
| Fail-closed unknown allergens | `NULL` is not interpreted as “no allergens.” This can hide a dish whose metadata is incomplete, but avoids claiming safety without data. |
| One restaurant per cart and versioned previews | Keeps delivery fees/order totals unambiguous. Every mutation increments the version, making stale `confirmation_id`s unusable. |
| Open-Meteo suggestions with timeout/fallback | Weather is a no-key enhancement, not a food-ordering dependency. The API route uses a bounded request and returns a generic suggestion if weather is unavailable. |
| Render cold-start awareness | On deployments whose instance sleeps or scales to zero, first requests may be slower than warm local runs. `/health` is available, but the local M6 timing is not a Render latency/SLA claim. Keep chat and client UX tolerant of startup/network delay. |

## Evaluation and observability

`evals/intents.json` is the local 30-case suite, not the official 40-intent portal dataset. `npm run eval` from `apps/server` obtains a fresh evaluation token per case, calls the MCP server (and `/api/chat` for agentic cases), reports all five M6 metrics, and writes the full secret-free report to `evals/results/latest.json`. Cost is an explicitly labeled estimate using the recorded model, token-count, and illustrative price assumptions.

The server also exposes `/health`, logs idle PostgreSQL client errors, and logs sanitized unhandled rejections and MCP request failures. Logs are diagnostic only; user-facing errors avoid returning database credentials or raw secrets.
