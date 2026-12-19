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
  });
});
