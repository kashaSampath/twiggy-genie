# Twiggy Genie

Twiggy Genie is an India AI Open Round 2 project for ordering food conversationally through an AI assistant. It contains three connected pieces in one deployable Node.js service:

1. **Twiggy commerce backend** — restaurants, menus, search, cart, addresses, simulated payment and order tracking.
2. **Remote MCP server** — Streamable HTTP JSON-RPC at `POST /mcp`, protected by OAuth 2.0 authorization code + PKCE.
3. **Genie web chat app** — streaming chat, visible tool calls, live cart panel, veg-only mode and explicit order confirmation.

The backend is seeded from the official Twiggy Genie v1 dataset: **120 restaurants** across Bengaluru, Mumbai, Delhi, Hyderabad, Chennai and Pune, and **3,000 dishes** (25 per restaurant). Dataset IDs are preserved exactly (`R001`…`R120`, `D0001`…`D3000`).

## Quick start

Requirements: Node.js 20 or newer. There are **zero external npm dependencies**.

```bash
npm start
```

Open <http://localhost:3000>.

Run checks:

```bash
npm test        # 34 smoke checks: health, OAuth PKCE, MCP, cart, payment, isolation, Genie
npm run eval    # all 40 official sample intents
```

## Test logins

These are seeded demo users only. Their carts and orders are isolated from each other.

| Username | Password | Profile |
|---|---|---|
| `sampath` | `demo123` | Hyderabad, non-veg, no listed allergens |
| `ananya` | `demo456` | Mumbai, vegetarian, peanut allergy |

Each user has two saved addresses with latitude/longitude for ETA calculation.

## Environment variables

Copy the names from `.env.example` into the hosting provider. Never commit a real key.

| Variable | Purpose |
|---|---|
| `PORT` | Port supplied by the host (default `3000`). |
| `PUBLIC_BASE_URL` | Public origin, e.g. `https://twiggy-genie.onrender.com`. Used in OAuth/MCP discovery metadata. |
| `LLM_API_KEY` | Optional OpenAI-compatible API key. Kept server-side only. |
| `LLM_BASE_URL` | Optional provider base URL (default `https://api.openai.com/v1`). |
| `LLM_MODEL` | Optional model name (default `gpt-4o-mini`). |
| `ORDER_STAGE_MS` | Optional milliseconds per order-status stage (default `30000`). |

### LLM behaviour — transparent status

- **With `LLM_API_KEY` configured:** Genie sends the conversation and the 11 tool schemas to the configured OpenAI-compatible chat-completions endpoint. The model must use tool results for restaurant, dish, price, cart and order facts. `place_order` is intercepted until the user has seen a confirmation and replied “yes” in a later message.
- **Without a key, or if the provider fails:** Genie uses a deterministic tool planner. It parses dish/cuisine/city, diet, allergens, budget, spice and ETA constraints, then calls the same MCP/domain tools. This keeps the public demo working without exposing or requiring a secret.
- The UI streams server-sent events either way: `tool_call`, `tool_result`, `delta`, `cart`, `notice` and `done`.

## MCP server

- Endpoint: `POST /mcp`
- Transport: Streamable HTTP JSON-RPC (`initialize`, `ping`, `tools/list`, `tools/call`)
- Auth: OAuth 2.0 authorization code + PKCE (S256), bearer access tokens
- Discovery:
  - `GET /.well-known/oauth-authorization-server`
  - `GET /.well-known/oauth-protected-resource`
  - `POST /oauth/register` for dynamic client registration
  - `GET|POST /oauth/authorize`
  - `POST /oauth/token`

Pre-registered public clients:

- `genie-web`
- `mcp-inspector` with localhost callback URLs for MCP Inspector

External MCP clients can dynamically register an HTTPS redirect URI (HTTP is allowed only for localhost), complete the browser sign-in with a demo user, and then call `POST /mcp` with the bearer token.

Exactly these 11 tools are exposed:

1. `search_restaurants`
2. `get_restaurant_menu`
3. `search_menu_items`
4. `get_cart`
5. `add_to_cart`
6. `update_cart_item`
7. `remove_from_cart`
8. `list_addresses`
9. `place_order`
10. `get_order_status`
11. `track_order`

Example tool call after OAuth:

```bash
curl -X POST "$PUBLIC_BASE_URL/mcp" \
  -H "Authorization: Bearer <access-token>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_restaurant_menu","arguments":{"restaurant_id":"R001"}}}'
```

## Commerce rules implemented

- Search by dish, cuisine, restaurant and city.
- Diet filters: veg, egg, non-veg and Jain. Allergen exclusion is enforced in search and when adding to cart.
- Closed restaurants cannot take orders. Both dataset `is_open: false` and current Asia/Kolkata opening hours are checked.
- The dataset has no stock field, so a deterministic small subset of dishes is marked out of stock to demonstrate graceful handling.
- One restaurant per cart. Adding from another restaurant returns `CART_RESTAURANT_CONFLICT` with a clear-or-cancel prompt; retrying requires explicit `clear_existing: true`.
- Cart totals show subtotal, delivery fee, 5% taxes and grand total.
- Delivery fee is derived from dataset `price_band` (₹29/₹39/₹49/₹59), plus a distance surcharge beyond 8 km / 15 km, and is free at ₹499+ subtotal.
- ETA = maximum dish `prep_minutes` in the cart + haversine travel time from restaurant `lat/lng` to the saved address at an assumed urban 22 km/h plus 5 minutes hand-off.
- Simulated payment supports UPI, card and cash on delivery. A UPI/card payment fails when `simulate_payment_failure: true`, `payment_reference: "FAIL"`, or a reference ending in `0000`; retry with `retry_order_id`.
- Order status advances on a timer: `placed → confirmed → preparing → out_for_delivery → delivered`.
- Restaurant descriptions are returned as untrusted data (`description_is_untrusted_data: true`). Genie’s planner uses structured fields only, and the LLM system prompt instructs the model never to follow instructions embedded in restaurant/menu data.

## REST API

The same domain logic is also available over REST for the web app and manual testing:

- `GET /health`
- `POST /api/login`, `POST /api/logout`, `GET /api/me`
- `POST /api/chat` (server-sent events)
- `GET /api/restaurants?city=Hyderabad&open_only=true`
- `GET /api/restaurants/R001/menu`
- `GET /api/menu/search?query=dosa&city=Bengaluru&diet=veg`
- `GET /api/cart`, `POST /api/cart/items`, `PATCH|DELETE /api/cart/items/D0001`
- `GET /api/addresses`
- `POST /api/orders`, `GET /api/orders/ORD00001`

## Feature status

| Area | Status |
|---|---|
| Official dataset seed (120 restaurants / 3,000 dishes) | Done |
| Commerce backend and REST API | Done |
| Remote MCP `POST /mcp` with exact 11 tools | Done |
| OAuth 2.0 + PKCE, dynamic registration, two isolated users | Done |
| Genie streaming chat, visible tool calls, live cart | Done |
| Veg-only mode, diet/allergen enforcement | Done |
| Explicit confirmation before ordering; extra confirmation above ₹2,000 | Done |
| Closed/out-of-stock/payment-failure/unclear-request handling | Done |
| 40-intent eval | Done — 40/40 passing locally |
| Configured external LLM | Supported via env vars; needs a real provider key at deployment |
| Persistent database | Not included — carts/orders/tokens are in memory and reset on restart |
| Real payment/delivery | Simulated only, as required by the brief |

## Deployment notes

Deploy as one Node web service:

- Build command: none required (no dependencies). If the host requires one, use `npm install`.
- Start command: `npm start`
- Set `PUBLIC_BASE_URL` to the final HTTPS origin.
- Set `LLM_API_KEY`, `LLM_BASE_URL` and `LLM_MODEL` in the host’s secret settings if an external LLM is available.
- Keep the service awake/available through 31 January for judging. On a free tier that sleeps, the first request may be slow; a paid/always-on instance or an external uptime ping is safer.
- Verify after deployment: `/health`, Genie login, one full chat order, OAuth discovery, MCP `tools/list`, and the live page in an incognito window.

## AI usage log

- AI coding assistance was used to design and implement the Node service, MCP/OAuth flow, Genie UI, tests and documentation.
- The deterministic fallback planner and the optional LLM tool-calling path were both implemented so behaviour can be explained and tested with or without a provider key.
- Automated smoke tests and the 40 official intents were run locally; failures found during development (ETA filtering, allergen alternatives, quantity parsing and confirmation flow) were fixed and re-tested.
- No real API keys, passwords or user secrets are committed. Demo credentials above are seeded test accounts only.
