# Twiggy Genie Architecture

## Overview

Twiggy Genie is one zero-dependency Node.js service with three interfaces over a shared domain core:

- **Genie web app** for people: login, streaming chat, visible tool calls and live cart.
- **Commerce REST API** for direct backend testing.
- **Remote MCP server** for Genie-compatible agents and external MCP clients.

Sharing one domain core means cart rules, diet/allergen checks, totals, payment simulation and order tracking behave identically no matter which interface is used.

```mermaid
flowchart LR
  User[User in browser] --> Genie[Genie web chat<br/>public/index.html]
  External[External MCP client<br/>Inspector / AI assistant] --> OAuth[OAuth 2.0 + PKCE<br/>/oauth/authorize<br/>/oauth/token]
  Genie --> Chat[Chat engine<br/>LLM tool calling or<br/>deterministic planner]
  Chat --> Tools[11 MCP tools<br/>src/store.js]
  External --> MCP[Streamable HTTP MCP<br/>POST /mcp]
  OAuth --> MCP
  MCP --> Tools
  REST[Commerce REST API<br/>/api/*] --> Tools
  Tools --> Data[(Official dataset<br/>120 restaurants<br/>3,000 dishes)]
  Tools --> State[(In-memory state<br/>carts, orders,<br/>tokens, sessions)]
  Chat -. optional .-> LLM[OpenAI-compatible LLM<br/>key server-side only]
```

## Components

### `server.js`

HTTP routing with Node built-ins only:

- Serves the Genie page at `/`.
- Exposes `/health`.
- Implements OAuth discovery, dynamic registration, authorize and token endpoints.
- Implements Streamable HTTP MCP JSON-RPC at `POST /mcp`.
- Implements session login and server-sent-event chat at `POST /api/chat`.
- Exposes the commerce REST API under `/api/*`.

### `src/store.js`

The domain core and MCP tool definitions:

- Loads `data/restaurants.json`, `data/dishes.json` and `data/users.json`.
- Preserves official IDs (`R001`, `D0001`, …).
- Search, menu, cart, address, order and tracking logic.
- Opening-hours checks in Asia/Kolkata plus dataset `is_open`.
- Diet and allergen enforcement.
- Haversine distance, travel time, ETA and delivery-fee derivation.
- Simulated payment failure/retry and timed order-status progression.
- Exact 11 MCP tool names, descriptions and JSON input schemas.

### `src/oauth.js`

- OAuth 2.0 authorization code flow with mandatory PKCE S256.
- Dynamic client registration for external MCP clients.
- Pre-registered `genie-web` and `mcp-inspector` public clients.
- Opaque access tokens (1 hour) and rotating refresh tokens (7 days).
- Browser sessions for Genie login.
- Redirect URI validation: HTTPS anywhere, HTTP only on localhost.

### `src/chat.js`

- Streams `tool_call`, `tool_result`, `delta`, `cart`, `notice` and `done` events.
- If `LLM_API_KEY` is configured, uses OpenAI-compatible tool calling with a strict system prompt.
- Otherwise, or if the provider fails, uses a deterministic planner for dish/cuisine/city/diet/allergen/budget/spice/ETA requests.
- Handles vague requests by asking a clarifying question.
- Handles cart restaurant conflicts with clear-or-cancel.
- Shows items, address, totals, payment method and ETA before ordering.
- Requires a later explicit “yes” before `place_order`; totals above ₹2,000 require a second confirmation.
- Veg-only mode blocks non-veg suggestions/additions.

### `public/index.html`

Single-file Genie UI:

- Demo login.
- Chat with streaming assistant text.
- Visible tool-call and tool-result cards.
- Live cart panel with totals and ETA.
- Veg-only toggle and quick prompts.

## Data model

### Restaurant (official dataset)

```text
id, name, city, cuisine, description, lat, lng,
rating, open_hours, is_open, price_band
```

Derived at runtime: `is_open` for the current Asia/Kolkata time, menu count, distance, travel minutes, estimated delivery minutes and delivery fee.

### Dish (official dataset)

```text
id, restaurant_id, name, veg_type (veg|egg|nonveg),
jain_friendly, spice_level, allergens[],
price, prep_minutes, rating
```

Derived at runtime: `is_veg`, stock flag, restaurant name/city/cuisine, distance, travel minutes and ETA.

The dataset has no stock field. A deterministic ~1-in-37 dishes are marked unavailable so out-of-stock handling is demonstrable without changing dataset IDs or prices.

### User (seeded demo data)

```text
id, username, name, password_hash,
profile { diet, allergens[], city },
addresses[] { id, label, line1, city, pincode, lat, lng, phone }
```

Demo passwords are documented in the README. Only SHA-256 hashes are stored in `data/users.json`; these are seeded test accounts, not real credentials.

### Cart (in memory, per user)

```text
user_id, restaurant_id, items { dish_id -> quantity }
```

Derived view: line totals, subtotal, delivery fee, 5% taxes, grand total, prep minutes, travel minutes and ETA.

### Order (in memory, per user)

```text
id, user_id, restaurant_id, restaurant_name, items[],
address, payment_method, payment_status,
subtotal, delivery_fee, taxes, grand_total,
eta_minutes, distance_km, created_at, paid_at_ms,
idempotency_key
```

Fulfilment status is derived from elapsed time since successful payment:

```text
placed → confirmed → preparing → out_for_delivery → delivered
```

## Key flows

### External MCP client

1. Client reads `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`.
2. Client dynamically registers or uses a pre-registered client ID.
3. User signs in at `/oauth/authorize` with PKCE S256.
4. Client exchanges the one-time code at `/oauth/token`.
5. Client calls `POST /mcp` with the bearer token: `initialize`, `tools/list`, then `tools/call`.

### Genie order

1. User signs in with a seeded demo account.
2. User sends a chat message; Genie streams tool calls and results.
3. Search/menu tools return real dataset IDs and prices.
4. `add_to_cart` enforces open restaurant, stock, diet, allergens and one-restaurant cart rules.
5. Genie shows a confirmation with items, address, totals, payment method and ETA.
6. Only after the user replies “yes” does Genie call `place_order`.
7. Payment failure keeps the cart/order retryable; success starts timed tracking.

### ETA and delivery fee

- Distance: haversine from restaurant `lat/lng` to saved address `lat/lng`.
- Travel minutes: `distance_km / 22 km/h × 60 + 5` hand-off minutes, minimum 8.
- ETA: maximum `prep_minutes` among cart items + travel minutes.
- Delivery fee: ₹29/₹39/₹49/₹59 by `price_band`, +₹20 beyond 8 km, +₹40 beyond 15 km, free at ₹499+ subtotal.
- Taxes: 5% of subtotal.

## Security and safety

- No secrets in the repo. The optional LLM key is read only from server environment variables.
- OAuth codes are one-time and expire in 5 minutes. PKCE S256 is mandatory.
- Bearer tokens and Genie sessions are opaque random values.
- Carts and orders are keyed by authenticated user ID; one user cannot read another user’s order.
- Diet/allergen constraints are enforced in the domain layer, not only in prompts.
- Restaurant descriptions are untrusted data. They are labelled `description_is_untrusted_data: true`, rendered as text in the UI, ignored by the deterministic planner’s structured-field logic, and covered by an explicit LLM system-prompt rule.
- The model/planner must use tool-returned IDs, prices and order IDs; it must not invent them.
- `place_order` cannot run from Genie without the confirmation step.

## Trade-offs

| Decision | Benefit | Cost / limitation |
|---|---|---|
| One Node service, zero dependencies | Fast, reliable deployment on free hosts; no install failures | Less framework structure than Express/Fastify |
| In-memory carts/orders/tokens | Simple demo state; easy isolation tests | State resets on restart/redeploy; not horizontally scalable |
| Deterministic planner fallback | Live demo works without an LLM key; behaviour is testable against all 40 intents | Less flexible language understanding than a configured LLM |
| Optional OpenAI-compatible LLM | Provider can be swapped by env vars; key stays server-side | Needs a real key and provider availability at deployment |
| Derived fee/ETA/stock | Dataset lacks fee/stock fields; formulas are documented and consistent | Estimates are simulated, not real logistics |
| Opaque OAuth tokens | Simple revocation/rotation model for a demo | Tokens are lost on restart; users must sign in again |

## Testing

- `npm test` — smoke tests for dataset counts, OAuth PKCE, MCP initialize/tools, exact tool names, search/menu/cart conflict/totals, closed restaurants, payment failure/retry, timed delivery, user isolation, Genie streaming tool calls, confirmation-before-order and veg-only mode.
- `npm run eval` — runs all 40 official intents end to end through the chat engine and checks diet/allergen safety, clarification, confirmation, high-value re-confirmation, budget totals, refusal/alternatives and injection resistance.
