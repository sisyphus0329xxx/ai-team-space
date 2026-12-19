import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTeamEvent, validateTeamEvent, EVENT_SCHEMA_VERSION } from '../shared/eventSchema.js';
import { createAppServer } from '../server/app.js';
import { TeamSpaceStore } from '../server/store.js';

let activeServer = null;

afterEach(async () => {
  if (activeServer) {
    await new Promise((resolve) => activeServer.close(resolve));
    activeServer = null;
  }
});

async function startServer(now = 1_766_160_000_000) {
  const store = new TeamSpaceStore({ nowFn: () => now });
  const { server } = createAppServer({ store });
  activeServer = server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, store };
}

describe('P0-1: Unified Event Bus Schema v1.0', () => {
  it('exposes machine-readable schema descriptor via GET /api/events/schema', async () => {
    const { baseUrl } = await startServer();
    const res = await fetch(`${baseUrl}/api/events/schema`);
    assert.equal(res.status, 200);
    const schema = await res.json();
    assert.equal(schema.schema_version, EVENT_SCHEMA_VERSION);
    assert.ok(schema.types.includes('agent.status_changed'));
    assert.ok(schema.types.includes('budget.threshold_crossed'));
    assert.ok(schema.channels.includes('captain_sync'));
  });

  it('rejects malformed events with 400 and structured validation details', async () => {
    const { baseUrl } = await startServer();
    const res = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schema_version: '0.9',
        type: 'unknown.type',
        actor_id: 'hacker',
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.ok(Array.isArray(body.details));
    assert.ok(body.details.length >= 3);
  });

  it('accepts canonical v1.0 events, deduplicates by idempotency_key, and supports query filters', async () => {
    const now = 1_766_160_000_000;
    const { baseUrl } = await startServer(now);

    const evt = createTeamEvent({
      event_id: 'evt-p0-test-1',
      idempotency_key: 'idem-p0-unique-1',
      ts: now,
      type: 'agent.status_changed',
      channel: 'captain_sync',
      actor_id: 'muse',
      member_id: 'claude',
      project_id: 'proj-brand-rain',
      summary: '开始审稿脱敏初稿（≤3000字）',
      payload: { status: 'WORKING' },
    });

    assert.equal(validateTeamEvent(evt).ok, true);

    const first = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(evt),
    });
    assert.equal(first.status, 201);
    const firstBody = await first.json();
    assert.equal(firstBody.deduplicated, false);
    const countAfterFirst = firstBody.snapshot.eventBusMeta.totalEvents;

    // Duplicate idempotency_key must return 200 deduplicated=true without growing log
    const second = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...evt, event_id: 'evt-p0-test-dup' }),
    });
    assert.equal(second.status, 200);
    const secondBody = await second.json();
    assert.equal(secondBody.deduplicated, true);
    assert.equal(secondBody.snapshot.eventBusMeta.totalEvents, countAfterFirst);
    assert.equal(secondBody.snapshot.eventBusMeta.deduplicatedCount, 1);

    // Filter query
    const queryRes = await fetch(`${baseUrl}/api/events?memberId=claude&channel=captain_sync`);
    assert.equal(queryRes.status, 200);
    const queryBody = await queryRes.json();
    assert.equal(queryBody.events[0].idempotency_key, 'idem-p0-unique-1');
  });

  it('normalizes legacy POST /api/activity into canonical TeamEvent v1.0', async () => {
    const { baseUrl } = await startServer();
    const res = await fetch(`${baseUrl}/api/activity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memberId: 'doubao',
        status: 'WORKING',
        summary: '生成新版品牌封面草图',
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.event.schema_version, '1.0');
    assert.equal(body.event.type, 'agent.status_changed');
    assert.equal(body.event.payload.legacy_adapter, true);
  });
});
