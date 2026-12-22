'use strict';

const crypto = require('crypto');

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256Base64Url(value) {
  return crypto.createHash('sha256').update(value).digest('base64url');
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
  }[char]));
}

function isAllowedRedirect(uri) {
  try {
    const url = new URL(uri);
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  } catch {
    return false;
  }
}

class OAuthService {
  constructor(store) {
    this.store = store;
    this.clients = new Map([
      ['genie-web', {
        client_id: 'genie-web', client_name: 'Twiggy Genie Web', token_endpoint_auth_method: 'none',
        redirect_uris: ['http://localhost:3000/oauth/callback', 'http://127.0.0.1:3000/oauth/callback']
      }],
      ['mcp-inspector', {
        client_id: 'mcp-inspector', client_name: 'MCP Inspector', token_endpoint_auth_method: 'none',
        redirect_uris: [
          'http://localhost:6274/oauth/callback',
          'http://127.0.0.1:6274/oauth/callback',
          'http://localhost:6274/oauth/callback/debug',
          'http://127.0.0.1:6274/oauth/callback/debug'
        ]
      }]
    ]);
    this.codes = new Map();
    this.accessTokens = new Map();
    this.refreshTokens = new Map();
    this.sessions = new Map();
  }

  metadata(origin) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      scopes_supported: ['mcp']
    };
  }

  protectedResourceMetadata(origin) {
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp']
    };
  }

  registerClient(body = {}) {
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (!redirectUris.length || !redirectUris.every(isAllowedRedirect)) {
      return { error: 'invalid_redirect_uri', error_description: 'redirect_uris must contain HTTPS URLs (HTTP allowed only for localhost).' };
    }
    const authMethod = body.token_endpoint_auth_method === 'client_secret_post' ? 'client_secret_post' : 'none';
    const client = {
      client_id: `client_${randomToken(12)}`,
      client_name: String(body.client_name || 'MCP Client').slice(0, 100),
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
      scope: 'mcp'
    };
    if (authMethod === 'client_secret_post') client.client_secret = randomToken(32);
    this.clients.set(client.client_id, client);
    return { ...client, client_id_issued_at: Math.floor(Date.now() / 1000) };
  }

  validateAuthorizeParams(params) {
    const client = this.clients.get(params.client_id);
    if (!client) return { error: 'Unknown client_id. Register the client first or use genie-web/mcp-inspector.' };
    if (params.response_type !== 'code') return { error: 'response_type must be code.' };
    if (!params.redirect_uri || !client.redirect_uris.includes(params.redirect_uri)) {
      return { error: 'redirect_uri does not match the registered client.' };
    }
    if (!params.code_challenge || params.code_challenge_method !== 'S256') {
      return { error: 'PKCE with code_challenge_method=S256 is required.' };
    }
    return { client };
  }

  authorizePage(params, error = '') {
    const fields = ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method']
      .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(params[name] || '')}">`).join('\n');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Twiggy Genie sign in</title><style>body{font-family:system-ui,sans-serif;background:#fff7ed;margin:0;display:grid;place-items:center;min-height:100vh}.card{background:white;padding:28px;border-radius:20px;box-shadow:0 20px 50px #0002;width:min(420px,calc(100% - 32px))}label{display:block;font-weight:650;margin:16px 0 6px}input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #ddd;border-radius:10px}button{width:100%;margin-top:20px;padding:13px;border:0;border-radius:999px;background:#ea580c;color:white;font-weight:750}.error{background:#fff1f2;color:#be123c;padding:10px;border-radius:10px}.muted{color:#64748b}</style></head>
<body><main class="card"><h1>Twiggy Genie</h1><p class="muted">Sign in to authorise this MCP client. Demo users: <b>sampath / demo123</b> or <b>ananya / demo456</b>.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/oauth/authorize">${fields}
<label>Username<input name="username" autocomplete="username" required></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<button type="submit">Sign in and authorise</button></form></main></body></html>`;
  }

  authorize(params) {
    const validation = this.validateAuthorizeParams(params);
    if (validation.error) return { error: validation.error };
    const user = this.store.authenticate(params.username, params.password);
    if (!user) return { error: 'Invalid username or password.' };
    const code = randomToken(32);
    this.codes.set(code, {
      user_id: user.id,
      client_id: params.client_id,
      redirect_uri: params.redirect_uri,
      code_challenge: params.code_challenge,
      scope: params.scope || 'mcp',
      expires_at: Date.now() + 5 * 60 * 1000
    });
    const redirect = new URL(params.redirect_uri);
    redirect.searchParams.set('code', code);
    if (params.state) redirect.searchParams.set('state', params.state);
    return { redirect: redirect.toString() };
  }

  issueTokens(userId, clientId, scope = 'mcp') {
    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    this.accessTokens.set(accessToken, { user_id: userId, client_id: clientId, scope, expires_at: Date.now() + 60 * 60 * 1000 });
    this.refreshTokens.set(refreshToken, { user_id: userId, client_id: clientId, scope, expires_at: Date.now() + 7 * 24 * 60 * 60 * 1000 });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: refreshToken,
      scope
    };
  }

  token(params) {
    const client = this.clients.get(params.client_id);
    if (!client) return { error: 'invalid_client', error_description: 'Unknown client_id.' };
    if (client.token_endpoint_auth_method === 'client_secret_post' && params.client_secret !== client.client_secret) {
      return { error: 'invalid_client', error_description: 'Invalid client_secret.' };
    }
    if (params.grant_type === 'authorization_code') {
      const record = this.codes.get(params.code);
      if (!record || record.expires_at < Date.now()) return { error: 'invalid_grant', error_description: 'Code is invalid or expired.' };
      this.codes.delete(params.code); // one-time use, even on later validation failure
      if (record.client_id !== params.client_id || record.redirect_uri !== params.redirect_uri) {
        return { error: 'invalid_grant', error_description: 'Client or redirect_uri mismatch.' };
      }
      if (!params.code_verifier || sha256Base64Url(params.code_verifier) !== record.code_challenge) {
        return { error: 'invalid_grant', error_description: 'PKCE verification failed.' };
      }
      return this.issueTokens(record.user_id, record.client_id, record.scope);
    }
    if (params.grant_type === 'refresh_token') {
      const record = this.refreshTokens.get(params.refresh_token);
      if (!record || record.expires_at < Date.now() || record.client_id !== params.client_id) {
        return { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired.' };
      }
      this.refreshTokens.delete(params.refresh_token); // rotate
      return this.issueTokens(record.user_id, record.client_id, record.scope);
    }
    return { error: 'unsupported_grant_type' };
  }

  userFromBearer(req) {
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return null;
    const record = this.accessTokens.get(match[1]);
    if (!record || record.expires_at < Date.now()) return null;
    return this.store.userById.get(record.user_id) || null;
  }

  createSession(user) {
    const id = randomToken(32);
    this.sessions.set(id, { user_id: user.id, created_at: Date.now(), chat: {} });
    return id;
  }

  sessionFromRequest(req) {
    const cookie = req.headers.cookie || '';
    const match = /(?:^|;\s*)twiggy_session=([^;]+)/.exec(cookie);
    if (!match) return null;
    const id = decodeURIComponent(match[1]);
    const session = this.sessions.get(id);
    if (!session) return null;
    const user = this.store.userById.get(session.user_id);
    return user ? { id, session, user } : null;
  }

  destroySession(req) {
    const found = this.sessionFromRequest(req);
    if (found) this.sessions.delete(found.id);
  }
}

module.exports = { OAuthService, randomToken, sha256Base64Url, escapeHtml };
