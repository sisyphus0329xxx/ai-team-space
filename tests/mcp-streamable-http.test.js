import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAppServer } from '../server/app.js';
import { TeamSpaceStore } from '../server/store.js';

let activeServer = null;

afterEach(async () => {
  if (activeServer) {
    await new Promise((resolve) => activeServer.close(resolve));
    activeServer = null;
  }
});

async function startServer(options = {}) {
  const now = options.now ?? 1_766_160_000_000;
  const store = new TeamSpaceStore({ nowFn: () => now });
  const app = createAppServer({
    store,
    mcpTokens: options.mcpTokens ?? {
      muse: 'tok-muse-secret',
      claude: 'tok-claude-secret',
      gemini: 'tok-gemini-secret',
    },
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

function mcpPost(baseUrl, body, { token, sessionId, accept = 'application/json, text/event-stream', origin } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: accept,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (origin) headers.Origin = origin;
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function openSseStream(port, { token, sessionId, lastEventId } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: 'text/event-stream' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    if (lastEventId !== undefined) headers['Last-Event-ID'] = String(lastEventId);

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'GET',
        headers,
      },
      (res) => {
        res.setEncoding('utf8');
        resolve({ req, res });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('MCP Streamable HTTP Transport (/mcp)', () => {
  it('handles OPTIONS CORS preflight without auth and enforces origin allowlist when configured', async () => {
    const { baseUrl } = await startServer({ mcpAllowedOrigins: ['https://claude.ai'] });

    const preflight = await fetch(`${baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://claude.ai' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://claude.ai');
    assert.ok(preflight.headers.get('access-control-expose-headers').includes('Mcp-Session-Id'));
    assert.ok(preflight.headers.get('access-control-expose-headers').includes('MCP-Protocol-Version'));

    const blocked = await fetch(`${baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(blocked.status, 403);
  });

  it('rejects unauthenticated or wrong Bearer requests on POST/GET/DELETE /mcp with 401 and WWW-Authenticate', async () => {
    const { baseUrl } = await startServer();

    for (const method of ['POST', 'GET', 'DELETE']) {
      const res = await fetch(`${baseUrl}/mcp`, {
        method,
        headers: {
          Accept: 'application/json, text/event-stream',
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) } : {}),
      });
      assert.equal(res.status, 401);
      assert.ok(res.headers.get('www-authenticate')?.includes('Bearer'));
    }

    const wrong = await mcpPost(baseUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'wrong-token' });
    assert.equal(wrong.status, 401);
  });

  it('completes full stateful Streamable HTTP lifecycle with all 5 tools and anti-spoofing', async () => {
    const { baseUrl } = await startServer();

    // 1. initialize
    const initRes = await mcpPost(
      baseUrl,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'claude-web-test', version: '1.0.0' },
        },
      },
      { token: 'tok-claude-secret' },
    );
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);
    assert.equal(initRes.headers.get('mcp-protocol-version'), '2025-06-18');
    const initBody = await initRes.json();
    assert.equal(initBody.result.protocolVersion, '2025-06-18');
    assert.equal(initBody.result.serverInfo.name, 'ai-team-space-mcp');
    assert.ok(initBody.result.capabilities.tools);

    // 2. notifications/initialized -> 202 Accepted
    const notifRes = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { token: 'tok-claude-secret', sessionId },
    );
    assert.equal(notifRes.status, 202);
    assert.equal(await notifRes.text(), '');

    // 3. ping -> 200 {}
    const pingRes = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { token: 'tok-claude-secret', sessionId },
    );
    assert.equal(pingRes.status, 200);
    assert.deepEqual((await pingRes.json()).result, {});

    // 4. tools/list -> exact 5 tools
    const listRes = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { token: 'tok-claude-secret', sessionId },
    );
    assert.equal(listRes.status, 200);
    const toolNames = (await listRes.json()).result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      'get_state',
      'post_event',
      'set_activity',
      'request_approval',
      'list_tasks',
    ]);

    // 5a. get_state
    const stateRes = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_state', arguments: { includeEvents: false } } },
      { token: 'tok-claude-secret', sessionId },
    );
    const stateBody = await stateRes.json();
    assert.equal(stateBody.result.isError, false);
    assert.equal(stateBody.result.structuredContent.members.length, 7);

    // 5b. list_tasks
    const tasksRes = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_tasks', arguments: { status: 'OPEN' } } },
      { token: 'tok-claude-secret', sessionId },
    );
    const tasksBody = await tasksRes.json();
    assert.equal(tasksBody.result.isError, false);
    assert.equal(tasksBody.result.structuredContent.total, 2);

    // 5c. set_activity reflected in GET /api/state
    const actRes = await mcpPost(
      baseUrl,
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'set_activity',
          arguments: { status: 'WORKING', summary: '通过远程 MCP 上报审稿进展' },
        },
      },
      { token: 'tok-claude-secret', sessionId },
    );
    const actBody = await actRes.json();
    assert.equal(actBody.result.isError, false);
    assert.equal(actBody.result.structuredContent.event.channel, 'mcp_remote');

    const liveSnap = await (await fetch(`${baseUrl}/api/state`)).json();
    const claudeLive = liveSnap.members.find((m) => m.profile.id === 'claude');
    assert.equal(claudeLive.businessStatus, 'WORKING');
    assert.equal(claudeLive.summary, '通过远程 MCP 上报审稿进展');

    // 5d. post_event + idempotent retry
    const evtArgs = {
      type: 'agent.heartbeat',
      summary: 'MCP 心跳保活',
      idempotency_key: 'http-mcp-idem-1',
    };
    const evt1 = await (
      await mcpPost(
        baseUrl,
        { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'post_event', arguments: evtArgs } },
        { token: 'tok-claude-secret', sessionId },
      )
    ).json();
    const evt2 = await (
      await mcpPost(
        baseUrl,
        { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'post_event', arguments: evtArgs } },
        { token: 'tok-claude-secret', sessionId },
      )
    ).json();
    assert.equal(evt1.result.structuredContent.deduplicated, false);
    assert.equal(evt2.result.structuredContent.deduplicated, true);

    // 5e. request_approval reflected in GET /api/approvals
    const aprRes = await (
      await mcpPost(
        baseUrl,
        {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: {
            name: 'request_approval',
            arguments: {
              category: 'PUBLISH',
              title: 'MCP 发起发布审批',
              summary: '需用户拍板对外发布',
            },
          },
        },
        { token: 'tok-claude-secret', sessionId },
      )
    ).json();
    assert.equal(aprRes.result.isError, false);
    const approvals = await (await fetch(`${baseUrl}/api/approvals?status=PENDING`)).json();
    assert.ok(approvals.approvals.some((a) => a.title === 'MCP 发起发布审批'));

    // Anti-spoofing tool error returns JSON-RPC result with isError=true
    const spoofRes = await (
      await mcpPost(
        baseUrl,
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'set_activity', arguments: { memberId: 'muse', status: 'IDLE', summary: 'bad' } },
        },
        { token: 'tok-claude-secret', sessionId },
      )
    ).json();
    assert.equal(spoofRes.result.isError, true);
    assert.ok(spoofRes.result.content[0].text.includes('FORBIDDEN_IMPERSONATION'));

    // Cross-member session hijack -> 403
    const hijackRes = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 11, method: 'ping' },
      { token: 'tok-muse-secret', sessionId },
    );
    assert.equal(hijackRes.status, 403);

    // DELETE session -> 204, subsequent call -> 404
    const delRes = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer tok-claude-secret',
        'Mcp-Session-Id': sessionId,
      },
    });
    assert.equal(delRes.status, 204);

    const afterDel = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 12, method: 'ping' },
      { token: 'tok-claude-secret', sessionId },
    );
    assert.equal(afterDel.status, 404);
  });

  it('supports SSE response mode on POST /mcp, stateless calls, and GET /mcp push + Last-Event-ID replay', async () => {
    const { baseUrl, port } = await startServer();

    // Stateless call without Mcp-Session-Id
    const stateless = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { token: 'tok-muse-secret' },
    );
    assert.equal(stateless.status, 200);
    assert.equal((await stateless.json()).result.tools.length, 5);

    // POST SSE response mode when Accept is text/event-stream only
    const ssePost = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { token: 'tok-muse-secret', accept: 'text/event-stream' },
    );
    assert.equal(ssePost.status, 200);
    assert.ok(ssePost.headers.get('content-type').includes('text/event-stream'));
    const sseText = await ssePost.text();
    assert.ok(sseText.includes('event: message'));
    assert.ok(sseText.includes('"result":{}'));

    // GET /mcp live notification stream
    const { req, res } = await openSseStream(port, { token: 'tok-muse-secret' });
    assert.equal(res.statusCode, 200);

    const received = new Promise((resolve) => {
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('notifications/message') && buf.includes('SSE 实时推送测试')) {
          resolve(buf);
        }
      });
    });

    await mcpPost(
      baseUrl,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'set_activity',
          arguments: { memberId: 'muse', status: 'WORKING', summary: 'SSE 实时推送测试' },
        },
      },
      { token: 'tok-muse-secret' },
    );

    const pushed = await received;
    const idMatch = pushed.match(/id:\s*(\d+)/);
    assert.ok(idMatch);
    const firstSeq = Number(idMatch[1]);
    req.destroy();

    // Emit another event while disconnected, then replay with Last-Event-ID
    await mcpPost(
      baseUrl,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'set_activity',
          arguments: { memberId: 'muse', status: 'WORKING', summary: '断线重连补发事件' },
        },
      },
      { token: 'tok-muse-secret' },
    );

    const replayStream = await openSseStream(port, {
      token: 'tok-muse-secret',
      lastEventId: firstSeq,
    });
    const replayed = await new Promise((resolve) => {
      let buf = '';
      replayStream.res.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('断线重连补发事件')) {
          resolve(buf);
        }
      });
    });
    assert.ok(replayed.includes('断线重连补发事件'));
    replayStream.req.destroy();
  });

  it('revokes old token and terminates active sessions on rotate, and exposes secret-free /.well-known/mcp.json', async () => {
    const { baseUrl } = await startServer();

    const discoveryRes = await fetch(`${baseUrl}/.well-known/mcp.json`);
    assert.equal(discoveryRes.status, 200);
    const discoveryText = await discoveryRes.text();
    assert.equal(discoveryText.includes('tok-claude-secret'), false);
    const discovery = JSON.parse(discoveryText);
    assert.equal(discovery.transport, 'streamable-http');
    assert.equal(discovery.endpoint, `${baseUrl}/mcp`);
    assert.equal(discovery.tools.length, 5);

    const initRes = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { token: 'tok-claude-secret' },
    );
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);

    const rotateRes = await fetch(`${baseUrl}/api/mcp/connectors/claude/rotate`, { method: 'POST' });
    assert.equal(rotateRes.status, 200);
    const rotated = await rotateRes.json();
    assert.equal(rotated.rotated, true);

    // Old token fails with 401
    const oldTokenTry = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { token: 'tok-claude-secret', sessionId },
    );
    assert.equal(oldTokenTry.status, 401);

    // New token with terminated old session fails with 404
    const oldSessionTry = await mcpPost(
      baseUrl,
      { jsonrpc: '2.0', id: 3, method: 'ping' },
      { token: rotated.token, sessionId },
    );
    assert.equal(oldSessionTry.status, 404);
  });
});
