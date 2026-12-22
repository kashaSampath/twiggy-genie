'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { createApp } = require('../server');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const { server, store } = createApp({
    now: '2026-12-22T12:00:00+05:30',
    orderStageMs: 40
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let passed = 0;
  const check = (name, condition) => {
    assert(condition, name);
    passed += 1;
    console.log(`✓ ${name}`);
  };

  async function json(path, options = {}) {
    const response = await fetch(`${base}${path}`, options);
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { response, body, text };
  }

  async function oauthToken(username, password) {
    const redirectUri = 'http://localhost:6274/oauth/callback';
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const params = new URLSearchParams({
      client_id: 'mcp-inspector', redirect_uri: redirectUri, response_type: 'code',
      scope: 'mcp', state: 'smoke-state', code_challenge: challenge, code_challenge_method: 'S256'
    });
    const page = await fetch(`${base}/oauth/authorize?${params}`);
    check(`OAuth authorize page loads for ${username}`, page.status === 200 && (await page.text()).includes('Twiggy Genie'));
    const form = new URLSearchParams({
      ...Object.fromEntries(params), username, password
    });
    const authorize = await fetch(`${base}/oauth/authorize`, {
      method: 'POST', body: form, redirect: 'manual'
    });
    check(`OAuth authorize redirects for ${username}`, authorize.status === 302);
    const location = new URL(authorize.headers.get('location'));
    check('OAuth state is preserved', location.searchParams.get('state') === 'smoke-state');
    const code = location.searchParams.get('code');
    const token = await json('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: 'mcp-inspector', code,
        redirect_uri: redirectUri, code_verifier: verifier
      })
    });
    check(`OAuth PKCE token issued for ${username}`, token.response.status === 200 && Boolean(token.body.access_token));
    return token.body.access_token;
  }

  async function mcp(token, method, params = {}, id = 1) {
    return json('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
    });
  }
  async function tool(token, name, args = {}) {
    const result = await mcp(token, 'tools/call', { name, arguments: args });
    assert.strictEqual(result.response.status, 200, `${name} HTTP status`);
    return result.body.result;
  }

  try {
    const health = await json('/health');
    check('health reports official dataset counts', health.body.ok && health.body.restaurants === 120 && health.body.dishes === 3000);

    const unauthenticated = await mcp('bad-token', 'tools/list');
    check('MCP rejects missing/invalid bearer token', unauthenticated.response.status === 401);

    const sampathToken = await oauthToken('sampath', 'demo123');
    const init = await mcp(sampathToken, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
    check('MCP initialize works', init.body.result.serverInfo.name === 'twiggy-genie');
    const list = await mcp(sampathToken, 'tools/list');
    const names = list.body.result.tools.map((tool) => tool.name);
    assert.deepStrictEqual(names, [
      'search_restaurants', 'get_restaurant_menu', 'search_menu_items', 'get_cart', 'add_to_cart',
      'update_cart_item', 'remove_from_cart', 'list_addresses', 'place_order', 'get_order_status', 'track_order'
    ]);
    check('MCP exposes exactly the 11 required tools', true);

    const restaurants = await tool(sampathToken, 'search_restaurants', { city: 'Bengaluru', open_only: true, limit: 5 });
    check('search_restaurants returns Bengaluru results', restaurants.structuredContent.restaurants.length > 0);
    const menu = await tool(sampathToken, 'get_restaurant_menu', { restaurant_id: 'R001' });
    check('get_restaurant_menu preserves R001/D0001 IDs', menu.structuredContent.menu_items.some((dish) => dish.id === 'D0001'));
    const search = await tool(sampathToken, 'search_menu_items', {
      query: 'dosa', city: 'Bengaluru', diet: 'veg', open_only: true, in_stock_only: true, limit: 5
    });
    check('search_menu_items returns ETA and veg dishes', search.structuredContent.menu_items.every((dish) => dish.is_veg && dish.eta_minutes > 0));

    const added = await tool(sampathToken, 'add_to_cart', { dish_id: 'D0001', quantity: 2 });
    check('add_to_cart works with D0001', !added.isError && added.structuredContent.cart.item_count === 2);
    const cart = added.structuredContent.cart;
    check('cart totals include subtotal, fee, taxes and grand total',
      cart.subtotal === 686 && cart.taxes === 34.3 && cart.grand_total === Math.round((cart.subtotal + cart.delivery_fee + cart.taxes) * 100) / 100);

    const conflict = await tool(sampathToken, 'add_to_cart', { dish_id: 'D0026', quantity: 1 });
    check('one-restaurant cart conflict prompts clear-or-cancel',
      conflict.isError && conflict.structuredContent.error.code === 'CART_RESTAURANT_CONFLICT');
    const updated = await tool(sampathToken, 'update_cart_item', { dish_id: 'D0001', quantity: 1 });
    check('update_cart_item changes quantity', updated.structuredContent.cart.item_count === 1);
    const removed = await tool(sampathToken, 'remove_from_cart', { dish_id: 'D0001' });
    check('remove_from_cart empties cart', removed.structuredContent.cart.item_count === 0);
    await tool(sampathToken, 'add_to_cart', { dish_id: 'D0001', quantity: 1 });

    const closedRestaurant = store.restaurants.find((restaurant) => !restaurant.is_open);
    const closedDish = store.dishes.find((dish) => dish.restaurant_id === closedRestaurant.id);
    const closed = await tool(sampathToken, 'add_to_cart', { dish_id: closedDish.id, quantity: 1, clear_existing: true });
    check('closed restaurant cannot take orders', closed.isError && closed.structuredContent.error.code === 'RESTAURANT_CLOSED');

    const addresses = await tool(sampathToken, 'list_addresses', {});
    check('list_addresses returns saved addresses', addresses.structuredContent.addresses.length >= 2);
    const failed = await tool(sampathToken, 'place_order', {
      address_id: 'addr_sampath_bengaluru', payment_method: 'upi', simulate_payment_failure: true
    });
    check('simulated payment can fail', failed.structuredContent.payment_failed === true);
    const orderId = failed.structuredContent.order.order_id;
    const retried = await tool(sampathToken, 'place_order', { retry_order_id: orderId, payment_method: 'upi' });
    check('failed payment can be retried', retried.structuredContent.order.payment_status === 'paid');
    await sleep(230);
    const tracked = await tool(sampathToken, 'track_order', { order_id: orderId });
    check('order tracking reaches delivered on timer', tracked.structuredContent.order.status === 'delivered');
    const status = await tool(sampathToken, 'get_order_status', { order_id: orderId });
    check('get_order_status returns the same order', status.structuredContent.order.order_id === orderId);

    const ananyaToken = await oauthToken('ananya', 'demo456');
    const ananyaCart = await tool(ananyaToken, 'get_cart', {});
    check('second user cart is isolated', ananyaCart.structuredContent.cart.item_count === 0);
    const ananyaOrder = await tool(ananyaToken, 'get_order_status', { order_id: orderId });
    check('second user cannot read first user order', ananyaOrder.isError && ananyaOrder.structuredContent.error.code === 'ORDER_NOT_FOUND');

    const login = await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'sampath', password: 'demo123' })
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    check('Genie login works with seeded user', login.status === 200);
    async function chat(message, vegOnly = false) {
      const response = await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ message, veg_only: vegOnly })
      });
      return response.text();
    }
    const firstChat = await chat('Chicken biryani for two');
    check('Genie streams visible tool calls', firstChat.includes('event: tool_call') && firstChat.includes('search_menu_items'));
    check('Genie confirms before place_order', firstChat.includes('Please confirm before I place the order') && !firstChat.includes('"name":"place_order"'));
    const secondChat = await chat('yes');
    check('Genie places order only after explicit yes', secondChat.includes('Order placed successfully') && secondChat.includes('place_order'));
    const vegChat = await chat('Order chicken biryani', true);
    const me = await json('/api/me', { headers: { cookie } });
    check('veg-only mode never adds non-veg', me.body.cart.items.every((item) => item.veg_type === 'veg'));
    check('veg-only chat still responds safely', vegChat.includes('event: done'));

    console.log(`\nSmoke tests passed: ${passed}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
