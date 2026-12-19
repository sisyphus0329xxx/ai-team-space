import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer } from '../server/app.js';
import { TeamSpaceStore } from '../server/store.js';

let activeServer = null;

afterEach(async () => {
  if (activeServer) {
    await new Promise((resolve) => activeServer.close(resolve));
    activeServer = null;
  }
});

async function startServer() {
  const store = new TeamSpaceStore({ nowFn: () => 1_766_160_000_000 });
  const app = createAppServer({
    store,
    mcpTokens: {
      muse: 'tok-ui-muse-999999',
      claude: 'tok-ui-claude-888888',
      gemini: 'tok-ui-gemini-777777',
    },
  });
  activeServer = app.server;
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, ...app };
}

describe('MCP Connector Management API & UI Assets', () => {
  it('lists 7 members and 5 tools without leaking raw Bearer tokens', async () => {
    const { baseUrl } = await startServer();

    const res = await fetch(`${baseUrl}/api/mcp/connectors`);
    assert.equal(res.status, 200);
    const rawText = await res.text();
    assert.equal(rawText.includes('tok-ui-claude-888888'), false);
    assert.equal(rawText.includes('tok-ui-muse-999999'), false);

    const data = JSON.parse(rawText);
    assert.equal(data.transport, 'streamable-http');
    assert.equal(data.members.length, 7);
    assert.equal(data.tools.length, 5);
    assert.ok(data.endpointUrl.endsWith('/mcp'));
  });

  it('reveals member token with Claude/ChatGPT/JSON guides and increments telemetry on real tool call', async () => {
    const { baseUrl } = await startServer();

    const revealRes = await fetch(`${baseUrl}/api/mcp/connectors/claude/reveal`, {
      method: 'POST',
    });
    assert.equal(revealRes.status, 200);
    const revealed = await revealRes.json();
    assert.equal(revealed.token, 'tok-ui-claude-888888');
    assert.equal(revealed.guides.claudeWeb.headerName, 'Authorization');
    assert.equal(revealed.guides.chatgptWeb.bearerToken, 'tok-ui-claude-888888');
    assert.ok(revealed.guides.mcpJson.includes('streamable-http'));

    // Execute a real MCP tool call and confirm telemetry updates
    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${revealed.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_tasks', arguments: { status: 'OPEN' } },
      }),
    });
    assert.equal(callRes.status, 200);

    const listData = await (await fetch(`${baseUrl}/api/mcp/connectors`)).json();
    const claudeEntry = listData.members.find((m) => m.memberId === 'claude');
    assert.equal(claudeEntry.callCount, 1);
    assert.equal(claudeEntry.lastToolCalled, 'list_tasks');
  });

  it('exposes GET /api/tasks filters, health MCP metadata, and serves MCP UI assets', async () => {
    const { baseUrl } = await startServer();

    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.mcp.endpoint, '/mcp');
    assert.equal(health.mcp.transport, 'streamable-http');
    assert.equal(health.mcp.toolsCount, 5);

    const tasksRes = await fetch(`${baseUrl}/api/tasks?status=DELIVERED`);
    assert.equal(tasksRes.status, 200);
    const tasksData = await tasksRes.json();
    assert.equal(tasksData.total, 1);
    assert.equal(tasksData.tasks[0].status, 'DELIVERED');

    for (const asset of ['/components/mcpConnectorModal.js', '/app.js', '/styles.css']) {
      const res = await fetch(`${baseUrl}${asset}`);
      assert.equal(res.status, 200, `Expected ${asset} to return 200`);
    }

    assert.equal(health.mcp.oauth.enabled, true);
    assert.ok(health.mcp.oauth.authorizationServerMetadata.endsWith('/.well-known/oauth-authorization-server'));
  });

  it('exposes OAuth 2.1 discovery metadata in /api/mcp/connectors, supports JSON consent for self-test, and revokes grants', async () => {
    const { baseUrl } = await startServer();

    const connRes = await fetch(`${baseUrl}/api/mcp/connectors`);
    const connRaw = await connRes.text();
    assert.equal(connRaw.includes('tok-ui-gemini-777777'), false);
    const conn = JSON.parse(connRaw);
    assert.deepEqual(conn.authModes, ['oauth2_pkce_dcr', 'bearer']);
    assert.equal(conn.oauth.dcrEnabled, true);
    assert.deepEqual(conn.oauth.pkceMethods, ['S256']);
    assert.ok(conn.oauth.protectedResourceMetadata.endsWith('/.well-known/oauth-protected-resource'));

    // Register temporary client and run JSON consent flow (used by browser OAuth self-test)
    const redirectUri = `${baseUrl}/oauth/self-test-callback`;
    const reg = await (
      await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'UI Self-Test Client',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
        }),
      })
    ).json();

    const cryptoMod = await import('node:crypto');
    const verifier = cryptoMod.randomBytes(32).toString('base64url');
    const challenge = cryptoMod
      .createHash('sha256')
      .update(verifier)
      .digest('base64url');

    const getAuth = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&scope=mcp%3Aread&state=ui-st`,
    );
    assert.equal(getAuth.status, 200);
    const html = await getAuth.text();
    const cookie = (getAuth.headers.get('set-cookie') ?? '').split(';')[0];
    const requestId = html.match(/name="request_id"\s+value="([^"]*)"/)?.[1];
    const csrfToken = html.match(/name="csrf_token"\s+value="([^"]*)"/)?.[1];
    assert.ok(cookie && requestId && csrfToken);

    const consentRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        Cookie: cookie,
      },
      body: new URLSearchParams({
        request_id: requestId,
        csrf_token: csrfToken,
        member_id: 'gemini',
        credential: 'tok-ui-gemini-777777',
        decision: 'approve',
      }),
    });
    assert.equal(consentRes.status, 200);
    const consent = await consentRes.json();
    assert.equal(consent.ok, true);
    assert.equal(consent.state, 'ui-st');
    assert.ok(consent.code);

    const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: reg.client_id,
        code: consent.code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();

    const afterGrant = await (await fetch(`${baseUrl}/api/mcp/connectors`)).text();
    assert.equal(afterGrant.includes(tokens.access_token), false);
    const parsedAfter = JSON.parse(afterGrant);
    assert.equal(parsedAfter.oauth.grants.length, 1);
    const grantId = parsedAfter.oauth.grants[0].grantId;

    const revokeRes = await fetch(`${baseUrl}/api/mcp/oauth/grants/${encodeURIComponent(grantId)}/revoke`, {
      method: 'POST',
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((await revokeRes.json()).revoked, true);
    const finalConn = await (await fetch(`${baseUrl}/api/mcp/connectors`)).json();
    assert.equal(finalConn.oauth.grants.length, 0);
  });
});
