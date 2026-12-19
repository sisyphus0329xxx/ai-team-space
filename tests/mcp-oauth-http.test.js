import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createAppServer } from '../server/app.js';
import { TeamSpaceStore } from '../server/store.js';
import { computeS256Challenge } from '../server/mcpOAuth.js';

let activeServer = null;

afterEach(async () => {
  if (activeServer) {
    await new Promise((resolve) => activeServer.close(resolve));
    activeServer = null;
  }
});

async function startServer(options = {}) {
  const store = new TeamSpaceStore({ nowFn: () => 1_766_160_000_000 });
  const app = createAppServer({
    store,
    mcpTokens: options.mcpTokens ?? {
      muse: 'tok-http-muse',
      claude: 'tok-http-claude',
      gemini: 'tok-http-gemini',
    },
    mcpOAuthApprovalSecret: options.mcpOAuthApprovalSecret,
    mcpAllowedOrigins: options.mcpAllowedOrigins,
  });
  activeServer = app.server;
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    ...app,
  };
}

function makePkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = computeS256Challenge(verifier);
  return { verifier, challenge };
}

function extractHiddenInput(html, name) {
  const re = new RegExp(`name="${name}"\\s+value="([^"]*)"`);
  const match = html.match(re);
  return match ? match[1] : null;
}

function extractCookie(setCookieHeader, name) {
  if (!setCookieHeader) return '';
  const match = setCookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? `${name}=${match[1]}` : '';
}

function mcpPost(baseUrl, body, { token, sessionId } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function runFullOAuthFlow(baseUrl, { memberId = 'gemini', credential = 'tok-http-gemini', scope = 'mcp:read mcp:write_self mcp:approve_request offline_access', clientName = 'Gemini E2E', authMethod = 'none' } = {}) {
  const redirectUri = 'http://127.0.0.1:49999/oauth/callback';
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: authMethod,
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();

  const { verifier, challenge } = makePkcePair();
  const state = `st_${crypto.randomBytes(8).toString('hex')}`;
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('scope', scope);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('resource', `${baseUrl}/mcp`);

  const getAuth = await fetch(authUrl, { redirect: 'manual' });
  assert.equal(getAuth.status, 200);
  const html = await getAuth.text();
  const cookie = extractCookie(getAuth.headers.get('set-cookie'), 'ats_oauth_csrf');
  const requestId = extractHiddenInput(html, 'request_id');
  const csrfToken = extractHiddenInput(html, 'csrf_token');
  assert.ok(cookie && requestId && csrfToken);

  const postAuth = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: cookie,
    },
    body: new URLSearchParams({
      request_id: requestId,
      csrf_token: csrfToken,
      member_id: memberId,
      credential,
      decision: 'approve',
    }),
  });
  assert.equal(postAuth.status, 302);
  const location = new URL(postAuth.headers.get('location'));
  assert.equal(location.searchParams.get('state'), state);
  assert.equal(location.searchParams.get('iss'), baseUrl);
  const code = location.searchParams.get('code');
  assert.ok(code);

  const tokenParams = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    resource: `${baseUrl}/mcp`,
  });
  const tokenHeaders = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (authMethod === 'client_secret_basic') {
    tokenHeaders.Authorization = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`;
  } else {
    tokenParams.set('client_id', client.client_id);
    if (authMethod === 'client_secret_post') {
      tokenParams.set('client_secret', client.client_secret);
    }
  }

  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: tokenHeaders,
    body: tokenParams,
  });
  assert.equal(tokenRes.status, 200);
  const tokens = await tokenRes.json();

  return { client, redirectUri, verifier, code, tokens, tokenHeaders };
}

describe('MCP OAuth 2.1 End-to-End HTTP Flows', () => {
  it('returns 401 with RFC 9728 resource_metadata and serves discovery documents + CORS OPTIONS', async () => {
    const { baseUrl } = await startServer({ mcpAllowedOrigins: ['https://gemini.google.com'] });

    const unauth = await mcpPost(baseUrl, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(unauth.status, 401);
    const wwwAuth = unauth.headers.get('www-authenticate') ?? '';
    assert.ok(wwwAuth.includes(`resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`));

    for (const metaPath of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await fetch(`${baseUrl}${metaPath}`);
      assert.equal(res.status, 200);
      const prm = await res.json();
      assert.equal(prm.resource, `${baseUrl}/mcp`);
      assert.deepEqual(prm.authorization_servers, [baseUrl]);
    }

    const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(asRes.status, 200);
    const asMeta = await asRes.json();
    assert.equal(asMeta.issuer, baseUrl);
    assert.equal(asMeta.registration_endpoint, `${baseUrl}/oauth/register`);
    assert.equal(asMeta.authorization_endpoint, `${baseUrl}/oauth/authorize`);
    assert.equal(asMeta.token_endpoint, `${baseUrl}/oauth/token`);
    assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);

    const preflight = await fetch(`${baseUrl}/oauth/register`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://gemini.google.com' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://gemini.google.com');

    const mcpWellKnown = await (await fetch(`${baseUrl}/.well-known/mcp.json`)).json();
    assert.equal(mcpWellKnown.authentication.type, 'oauth2');
    assert.deepEqual(mcpWellKnown.authentication.methods, ['oauth2', 'bearer']);
  });

  it('completes full DCR -> Consent (retry + deny + approve) -> PKCE S256 -> MCP tools -> anti-spoofing -> DELETE', async () => {
    const { baseUrl } = await startServer();

    // Test retry on wrong credential + deny flow
    const reg = await (
      await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Gemini Deny Check',
          redirect_uris: ['http://127.0.0.1:49998/cb'],
        }),
      })
    ).json();
    const { challenge } = makePkcePair();
    const authUrl = `${baseUrl}/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent('http://127.0.0.1:49998/cb')}&code_challenge=${challenge}&code_challenge_method=S256&state=deny-st`;
    const getAuth = await fetch(authUrl);
    const html = await getAuth.text();
    const cookie = extractCookie(getAuth.headers.get('set-cookie'), 'ats_oauth_csrf');
    const requestId = extractHiddenInput(html, 'request_id');
    const csrfToken = extractHiddenInput(html, 'csrf_token');

    const wrongCredRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: new URLSearchParams({
        request_id: requestId,
        csrf_token: csrfToken,
        member_id: 'gemini',
        credential: 'wrong-secret',
        decision: 'approve',
      }),
    });
    assert.equal(wrongCredRes.status, 401);
    assert.ok((await wrongCredRes.text()).includes('凭证无效'));

    const denyRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: new URLSearchParams({
        request_id: requestId,
        csrf_token: csrfToken,
        decision: 'deny',
      }),
    });
    assert.equal(denyRes.status, 302);
    assert.ok(denyRes.headers.get('location').includes('error=access_denied'));

    // Full approved flow for gemini
    const { tokens } = await runFullOAuthFlow(baseUrl, { memberId: 'gemini', credential: 'tok-http-gemini' });

    const initRes = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { token: tokens.access_token },
    );
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);

    // Self write succeeds
    const selfWrite = await (
      await mcpPost(
        baseUrl,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'set_activity', arguments: { status: 'WORKING', summary: 'Gemini OAuth 2.1 联调成功' } },
        },
        { token: tokens.access_token, sessionId },
      )
    ).json();
    assert.equal(selfWrite.result.isError, false);

    // Impersonating muse is still blocked
    const spoof = await (
      await mcpPost(
        baseUrl,
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'set_activity', arguments: { memberId: 'muse', status: 'IDLE', summary: 'bad' } },
        },
        { token: tokens.access_token, sessionId },
      )
    ).json();
    assert.equal(spoof.result.isError, true);
    assert.ok(spoof.result.content[0].text.includes('FORBIDDEN_IMPERSONATION'));

    // Legacy static Bearer works concurrently on /mcp
    const legacyCall = await (
      await mcpPost(
        baseUrl,
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_state', arguments: { includeEvents: false } } },
        { token: 'tok-http-claude' },
      )
    ).json();
    assert.equal(legacyCall.result.isError, false);

    // Delete OAuth session
    const delRes = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokens.access_token}`, 'Mcp-Session-Id': sessionId },
    });
    assert.equal(delRes.status, 204);
  });

  it('enforces INSUFFICIENT_SCOPE on read-only OAuth tokens', async () => {
    const { baseUrl } = await startServer();
    const { tokens } = await runFullOAuthFlow(baseUrl, {
      memberId: 'gemini',
      credential: 'tok-http-gemini',
      scope: 'mcp:read',
    });

    const readRes = await (
      await mcpPost(
        baseUrl,
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_state', arguments: { includeEvents: false } } },
        { token: tokens.access_token },
      )
    ).json();
    assert.equal(readRes.result.isError, false);

    const writeRes = await (
      await mcpPost(
        baseUrl,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'set_activity', arguments: { status: 'WORKING', summary: 'should fail' } },
        },
        { token: tokens.access_token },
      )
    ).json();
    assert.equal(writeRes.result.isError, true);
    assert.ok(writeRes.result.content[0].text.includes('INSUFFICIENT_SCOPE'));
  });

  it('handles refresh rotation, reuse revocation, RFC 7009 revoke, and static token rotation cascading', async () => {
    const { baseUrl } = await startServer();

    // 1. Refresh rotation + reuse detection
    const flow1 = await runFullOAuthFlow(baseUrl, {
      memberId: 'gemini',
      credential: 'tok-http-gemini',
      authMethod: 'client_secret_basic',
    });
    const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: flow1.tokenHeaders,
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: flow1.tokens.refresh_token,
      }),
    });
    assert.equal(refreshRes.status, 200);
    const rotatedTokens = await refreshRes.json();
    assert.ok(rotatedTokens.access_token);

    // Reusing old refresh token revokes grant -> /mcp returns 401
    const reuseRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: flow1.tokenHeaders,
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: flow1.tokens.refresh_token,
      }),
    });
    assert.equal(reuseRes.status, 400);
    assert.equal((await mcpPost(baseUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: rotatedTokens.access_token })).status, 401);

    // 2. RFC 7009 /oauth/revoke terminates active session
    const flow2 = await runFullOAuthFlow(baseUrl, { memberId: 'claude', credential: 'tok-http-claude' });
    const initRes = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { token: flow2.tokens.access_token },
    );
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);

    const revokeRes = await fetch(`${baseUrl}/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: flow2.client.client_id,
        token: flow2.tokens.refresh_token,
      }),
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((await mcpPost(baseUrl, { jsonrpc: '2.0', id: 2, method: 'ping' }, { token: flow2.tokens.access_token, sessionId })).status, 401);

    // 3. Static token rotation revokes member's OAuth grants
    const flow3 = await runFullOAuthFlow(baseUrl, { memberId: 'claude', credential: 'tok-http-claude' });
    assert.equal((await mcpPost(baseUrl, { jsonrpc: '2.0', id: 3, method: 'ping' }, { token: flow3.tokens.access_token })).status, 200);

    const rotateStatic = await fetch(`${baseUrl}/api/mcp/connectors/claude/rotate`, { method: 'POST' });
    assert.equal(rotateStatic.status, 200);
    assert.equal((await mcpPost(baseUrl, { jsonrpc: '2.0', id: 4, method: 'ping' }, { token: flow3.tokens.access_token })).status, 401);

    // 4. Admin grant revoke endpoint
    const flow4 = await runFullOAuthFlow(baseUrl, { memberId: 'gemini', credential: 'tok-http-gemini' });
    const connRaw = await (await fetch(`${baseUrl}/api/mcp/connectors`)).text();
    assert.equal(connRaw.includes(flow4.tokens.access_token), false);
    assert.equal(connRaw.includes(flow4.tokens.refresh_token), false);
    const conn = JSON.parse(connRaw);
    assert.ok(conn.oauth.grants.length >= 1);
    const targetGrant = conn.oauth.grants[0];

    const adminRevoke = await fetch(`${baseUrl}/api/mcp/oauth/grants/${encodeURIComponent(targetGrant.grantId)}/revoke`, {
      method: 'POST',
    });
    assert.equal(adminRevoke.status, 200);
    assert.equal((await adminRevoke.json()).revoked, true);
    assert.equal((await mcpPost(baseUrl, { jsonrpc: '2.0', id: 5, method: 'ping' }, { token: flow4.tokens.access_token })).status, 401);
  });
});
