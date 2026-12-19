import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  canTransitionBusinessState,
  computeFreshnessTier,
  STALE_THRESHOLDS_MS,
} from '../shared/stateMachine.js';
import { createTeamEvent } from '../shared/eventSchema.js';
import { createAppServer } from '../server/app.js';
import { TeamSpaceStore } from '../server/store.js';

let activeServer = null;

afterEach(async () => {
  if (activeServer) {
    await new Promise((resolve) => activeServer.close(resolve));
    activeServer = null;
  }
});

async function startClockedServer(initialNow) {
  let clock = initialNow;
  const store = new TeamSpaceStore({ nowFn: () => clock });
  const { server } = createAppServer({ store });
  activeServer = server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    store,
    advance: (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
}

describe('P0-2: Tiered State Machine & Layered STALE', () => {
  it('classifies FRESH -> STALE_L1 -> STALE_L2 -> OFFLINE strictly by elapsed age', () => {
    assert.equal(computeFreshnessTier(0), 'FRESH');
    assert.equal(computeFreshnessTier(60_000), 'FRESH');
    assert.equal(computeFreshnessTier(60_001), 'STALE_L1');
    assert.equal(computeFreshnessTier(300_000), 'STALE_L1');
    assert.equal(computeFreshnessTier(300_001), 'STALE_L2');
    assert.equal(computeFreshnessTier(900_000), 'STALE_L2');
    assert.equal(computeFreshnessTier(900_001), 'OFFLINE');
  });

  it('transitions worker across FRESH -> STALE_L1 -> STALE_L2 (idempotent escalation) -> OFFLINE -> FRESH via heartbeat preserving businessStatus', async () => {
    const t0 = 1_766_160_000_000;
    const { baseUrl, advance } = await startClockedServer(t0);

    // Muse is WORKING at t0 - 8s => FRESH
    let snap = await (await fetch(`${baseUrl}/api/state`)).json();
    let muse = snap.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.businessStatus, 'WORKING');
    assert.equal(muse.freshnessTier, 'FRESH');
    assert.equal(muse.animationActive, true);

    // Advance 60s -> age=68s => STALE_L1, animation strictly stopped, businessStatus preserved
    advance(60_000);
    snap = await (await fetch(`${baseUrl}/api/state`)).json();
    muse = snap.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.freshnessTier, 'STALE_L1');
    assert.equal(muse.status, 'STALE');
    assert.equal(muse.businessStatus, 'WORKING');
    assert.equal(muse.animationActive, false);

    // Advance +250s -> age=318s (>300s) => STALE_L2 + idempotent agent.stale_escalated event
    advance(250_000);
    snap = await (await fetch(`${baseUrl}/api/state`)).json();
    muse = snap.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.freshnessTier, 'STALE_L2');
    assert.equal(muse.requiresEscalation, true);
    assert.equal(muse.animationActive, false);

    // Polling /api/state again must NOT duplicate escalation events
    const escalatedBefore = snap.recentEvents.filter(
      (e) => e.type === 'agent.stale_escalated' && e.member_id === 'muse',
    ).length;
    assert.equal(escalatedBefore, 1);
    const snap2 = await (await fetch(`${baseUrl}/api/state`)).json();
    const escalatedAfter = snap2.recentEvents.filter(
      (e) => e.type === 'agent.stale_escalated' && e.member_id === 'muse',
    ).length;
    assert.equal(escalatedAfter, 1);

    // Advance +600s -> age=918s (>900s) => OFFLINE
    advance(600_000);
    snap = await (await fetch(`${baseUrl}/api/state`)).json();
    muse = snap.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.freshnessTier, 'OFFLINE');
    assert.equal(muse.animationActive, false);

    // Pure heartbeat recovers freshness to FRESH while preserving WORKING businessStatus
    const hbRes = await fetch(`${baseUrl}/api/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 'muse' }),
    });
    assert.equal(hbRes.status, 201);
    const hbBody = await hbRes.json();
    muse = hbBody.snapshot.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.freshnessTier, 'FRESH');
    assert.equal(muse.businessStatus, 'WORKING');
    assert.equal(muse.status, 'WORKING');
    assert.equal(muse.animationActive, true);
  });

  it('keeps WAITING_APPROVAL visible as overdue while stopping animation when >60s stale', async () => {
    const t0 = 1_766_160_000_000;
    const { baseUrl, advance } = await startClockedServer(t0);

    // gemini is WAITING_APPROVAL at t0 - 20s; advance 60s -> age=80s
    advance(STALE_THRESHOLDS_MS.L1_SOFT);
    const snap = await (await fetch(`${baseUrl}/api/state`)).json();
    const gemini = snap.members.find((m) => m.profile.id === 'gemini');
    assert.equal(gemini.businessStatus, 'WAITING_APPROVAL');
    assert.equal(gemini.status, 'WAITING_APPROVAL');
    assert.equal(gemini.freshnessTier, 'STALE_L1');
    assert.equal(gemini.approvalOverdue, true);
    assert.equal(gemini.animationActive, false);
  });

  it('enforces transition guard preventing PAUSED_BUDGET -> WORKING without explicit override', async () => {
    const t0 = 1_766_160_000_000;
    const { baseUrl } = await startClockedServer(t0);

    assert.equal(canTransitionBusinessState('PAUSED_BUDGET', 'WORKING'), false);
    assert.equal(canTransitionBusinessState('PAUSED_BUDGET', 'WORKING', { budgetOverride: true }), true);

    // Put claude into PAUSED_BUDGET
    const pauseRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        createTeamEvent({
          ts: t0 + 1000,
          type: 'agent.status_changed',
          channel: 'budget_guard',
          actor_id: 'system',
          member_id: 'claude',
          summary: '预算熔断暂停任务',
          payload: { status: 'PAUSED_BUDGET' },
        }),
      ),
    });
    assert.equal(pauseRes.status, 201);

    // Direct jump to WORKING without budget_override must be rejected 409
    const illegalRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        createTeamEvent({
          ts: t0 + 2000,
          type: 'agent.status_changed',
          channel: 'captain_sync',
          actor_id: 'muse',
          member_id: 'claude',
          summary: '尝试绕过熔断恢复工作',
          payload: { status: 'WORKING' },
        }),
      ),
    });
    assert.equal(illegalRes.status, 409);

    // With explicit budget_override=true it succeeds
    const overrideRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        createTeamEvent({
          ts: t0 + 3000,
          type: 'agent.status_changed',
          channel: 'budget_guard',
          actor_id: 'user',
          member_id: 'claude',
          summary: '人工放行后恢复工作',
          payload: { status: 'WORKING', budget_override: true },
        }),
      ),
    });
    assert.equal(overrideRes.status, 201);
  });
});
