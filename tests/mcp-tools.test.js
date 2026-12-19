import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TeamSpaceStore } from '../server/store.js';
import { McpAuthManager } from '../server/mcpAuth.js';
import { executeMcpTool, MCP_TOOLS } from '../server/mcpTools.js';

function createContext(now = 1_766_160_000_000) {
  const store = new TeamSpaceStore({ nowFn: () => now });
  const auth = new McpAuthManager({
    tokens: {
      muse: 'tok-muse',
      claude: 'tok-claude',
      gemini: 'tok-gemini',
    },
    nowFn: () => now,
  });
  return {
    store,
    auth,
    muse: auth.verifyToken('tok-muse'),
    claude: auth.verifyToken('tok-claude'),
    gemini: auth.verifyToken('tok-gemini'),
  };
}

describe('MCP Tools (get_state / post_event / set_activity / request_approval / list_tasks)', () => {
  it('exposes the exact 5 required tools with valid JSON Schema metadata', () => {
    const names = MCP_TOOLS.map((t) => t.name);
    assert.deepEqual(names, [
      'get_state',
      'post_event',
      'set_activity',
      'request_approval',
      'list_tasks',
    ]);
    for (const tool of MCP_TOOLS) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(tool.description.length > 10);
      assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    }
  });

  it('get_state supports full snapshot, projectId/memberId filters, includeEvents=false, and rejects unknown memberId', () => {
    const { store, auth, claude } = createContext();

    const full = executeMcpTool('get_state', { eventLimit: 3 }, { store, auth, principal: claude });
    assert.equal(full.members.length, 7);
    assert.equal(full.caller.memberId, 'claude');
    assert.ok(full.recentEvents.length <= 3);

    const filtered = executeMcpTool(
      'get_state',
      { memberId: 'claude', projectId: 'proj-brand-rain', includeEvents: false },
      { store, auth, principal: claude },
    );
    assert.equal(filtered.members.length, 1);
    assert.equal(filtered.members[0].profile.id, 'claude');
    assert.equal(filtered.recentEvents, undefined);

    assert.throws(
      () => executeMcpTool('get_state', { memberId: 'nobody' }, { store, auth, principal: claude }),
      (err) => err.statusCode === 400,
    );
  });

  it('post_event defaults to mcp_remote, deduplicates, enforces anti-spoofing, schema, Notion gate, and budget cutoff', () => {
    const { store, auth, muse, claude } = createContext();

    const first = executeMcpTool(
      'post_event',
      {
        type: 'agent.heartbeat',
        summary: 'Claude 网页端连接器心跳',
        idempotency_key: 'mcp-hb-claude-1',
      },
      { store, auth, principal: claude },
    );
    assert.equal(first.accepted, true);
    assert.equal(first.deduplicated, false);
    assert.equal(first.event.channel, 'mcp_remote');
    assert.equal(first.event.actor_id, 'claude');
    assert.equal(first.event.member_id, 'claude');

    const dup = executeMcpTool(
      'post_event',
      {
        type: 'agent.heartbeat',
        summary: 'Claude 网页端连接器心跳重试',
        idempotency_key: 'mcp-hb-claude-1',
      },
      { store, auth, principal: claude },
    );
    assert.equal(dup.deduplicated, true);

    // Non-captain cannot spoof actor_id or member_id
    assert.throws(
      () =>
        executeMcpTool(
          'post_event',
          { type: 'agent.heartbeat', summary: 'spoof', member_id: 'muse' },
          { store, auth, principal: claude },
        ),
      (err) => err.statusCode === 403 && err.code === 'FORBIDDEN_IMPERSONATION',
    );
    assert.throws(
      () =>
        executeMcpTool(
          'post_event',
          { type: 'agent.heartbeat', summary: 'spoof actor', actor_id: 'muse' },
          { store, auth, principal: claude },
        ),
      (err) => err.statusCode === 403 && err.code === 'FORBIDDEN_IMPERSONATION',
    );

    // Non-captain cannot commit Notion inbox
    assert.throws(
      () =>
        executeMcpTool(
          'post_event',
          { type: 'inbox.committed', summary: 'illegal notion write', payload: { inbox_id: 'inbox-001' } },
          { store, auth, principal: claude },
        ),
      (err) => err.statusCode === 403,
    );

    // Invalid schema_version fails strict validation
    assert.throws(
      () =>
        executeMcpTool(
          'post_event',
          { type: 'agent.heartbeat', summary: 'bad ver', schema_version: '0.1' },
          { store, auth, principal: muse },
        ),
      (err) => err.statusCode === 400,
    );

    // Captain muse can publish on behalf of another member
    const capRes = executeMcpTool(
      'post_event',
      {
        type: 'agent.status_changed',
        member_id: 'gemini',
        summary: 'Muse 代为同步 Gemini 状态',
        payload: { status: 'WORKING' },
      },
      { store, auth, principal: muse },
    );
    assert.equal(capRes.event.actor_id, 'muse');
    assert.equal(capRes.event.member_id, 'gemini');

    // Trip 100% token budget circuit breaker -> task.dispatched blocked with 429
    store.recordTokenUsage({ memberId: 'muse', tokens: 1_000_000 });
    assert.throws(
      () =>
        executeMcpTool(
          'post_event',
          { type: 'task.dispatched', summary: '应被熔断拦截的新派活' },
          { store, auth, principal: muse },
        ),
      (err) => err.statusCode === 429 && err.code === 'BUDGET_CIRCUIT_OPEN',
    );
  });

  it('set_activity updates member state, enforces FSM guard and anti-spoofing', () => {
    const { store, auth, claude } = createContext();

    const updated = executeMcpTool(
      'set_activity',
      { status: 'WORKING', summary: '终稿润色中（脱敏文本 ≤3000 字）' },
      { store, auth, principal: claude },
    );
    assert.equal(updated.event.channel, 'mcp_remote');
    assert.equal(updated.member.businessStatus, 'WORKING');
    assert.equal(updated.member.summary, '终稿润色中（脱敏文本 ≤3000 字）');

    assert.throws(
      () =>
        executeMcpTool(
          'set_activity',
          { memberId: 'grok', status: 'IDLE', summary: 'impersonate' },
          { store, auth, principal: claude },
        ),
      (err) => err.statusCode === 403 && err.code === 'FORBIDDEN_IMPERSONATION',
    );
  });

  it('request_approval creates pending hard-gate item and transitions requester to WAITING_APPROVAL', () => {
    const { store, auth, claude } = createContext();
    const beforePending = store.queryApprovals({ status: 'PENDING' }).length;

    const res = executeMcpTool(
      'request_approval',
      {
        category: 'FREE_PII',
        title: '向 Claude Free 发送脱敏稿件确认',
        summary: '已完成脱敏，请用户确认后继续润色',
      },
      { store, auth, principal: claude },
    );
    assert.equal(res.approval.status, 'PENDING');
    assert.equal(res.approval.requesterId, 'claude');
    assert.equal(res.pendingCount, beforePending + 1);
    assert.equal(res.member.businessStatus, 'WAITING_APPROVAL');

    assert.throws(
      () =>
        executeMcpTool(
          'request_approval',
          { category: 'INVALID', title: 'bad', summary: 'bad' },
          { store, auth, principal: claude },
        ),
      (err) => err.statusCode === 400,
    );
  });

  it('list_tasks filters by projectId, ownerId, ME shortcut, status, search, and limit', () => {
    const { store, auth, gemini } = createContext();

    const all = executeMcpTool('list_tasks', {}, { store, auth, principal: gemini });
    assert.equal(all.total, 3);

    const mine = executeMcpTool('list_tasks', { ownerId: 'ME' }, { store, auth, principal: gemini });
    assert.equal(mine.total, 1);
    assert.equal(mine.tasks[0].ownerId, 'gemini');

    const open = executeMcpTool('list_tasks', { status: 'OPEN' }, { store, auth, principal: gemini });
    assert.equal(open.total, 2);

    const delivered = executeMcpTool(
      'list_tasks',
      { status: 'DELIVERED', projectId: 'proj-brand-rain' },
      { store, auth, principal: gemini },
    );
    assert.equal(delivered.total, 1);

    const searched = executeMcpTool('list_tasks', { search: '办公室', limit: 1 }, { store, auth, principal: gemini });
    assert.equal(searched.count, 1);
    assert.equal(searched.tasks[0].id, 'T-20261219-03');
  });
});
