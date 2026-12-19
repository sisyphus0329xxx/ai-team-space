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

async function startServer(now = 1_766_160_000_000) {
  let clock = now;
  const store = new TeamSpaceStore({ nowFn: () => clock });
  const { server } = createAppServer({ store });
  activeServer = server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    store,
    tick: (ms = 1000) => {
      clock += ms;
    },
  };
}

describe('P1-1: Token Budget Circuit Breaker 80/100', () => {
  it('transitions NORMAL (<80%) -> WARNING_80 (emitted once) -> TRIPPED_100 (auto pauses workers + 429 cutoff) -> Override recovery', async () => {
    const { baseUrl, tick } = await startServer();

    // Seed starts at 420k / 1,000k = 42% NORMAL
    let budget = await (await fetch(`${baseUrl}/api/budget`)).json();
    assert.equal(budget.tokensUsed, 420_000);
    assert.equal(budget.breakerState, 'NORMAL');
    assert.equal(budget.circuitOpen, false);

    // Add 400k -> 820k (82%) => triggers WARN_80 once
    tick();
    const warnRes = await fetch(`${baseUrl}/api/budget/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 'gemini', tokens: 400_000 }),
    });
    assert.equal(warnRes.status, 201);
    const warnBody = await warnRes.json();
    assert.equal(warnBody.budget.breakerState, 'WARNING_80');
    assert.equal(warnBody.budget.circuitOpen, false);
    assert.equal(warnBody.triggeredCrossings.length, 1);
    assert.equal(warnBody.triggeredCrossings[0].payload.level, 'WARN_80');

    // Add another 50k -> 870k (87%): WARN_80 must NOT fire a second time
    tick();
    const warnRes2 = await fetch(`${baseUrl}/api/budget/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 'muse', tokens: 50_000 }),
    });
    const warnBody2 = await warnRes2.json();
    assert.equal(warnBody2.budget.breakerState, 'WARNING_80');
    assert.equal(warnBody2.triggeredCrossings.length, 0);

    // Add 150k -> 1,020k (102%) => triggers TRIP_100 hard circuit breaker & auto-pauses WORKING members
    tick();
    const tripRes = await fetch(`${baseUrl}/api/budget/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 'antigravity', tokens: 150_000 }),
    });
    assert.equal(tripRes.status, 201);
    const tripBody = await tripRes.json();
    assert.equal(tripBody.budget.breakerState, 'TRIPPED_100');
    assert.equal(tripBody.budget.circuitOpen, true);
    assert.equal(tripBody.triggeredCrossings[0].payload.level, 'TRIP_100');

    // Previously WORKING members (muse, antigravity) are now PAUSED_BUDGET with animationActive=false
    const muse = tripBody.snapshot.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.businessStatus, 'PAUSED_BUDGET');
    assert.equal(muse.animationActive, false);

    // New work dispatch via POST /api/activity MUST be blocked with HTTP 429 BUDGET_CIRCUIT_OPEN
    tick();
    const blockedRes = await fetch(`${baseUrl}/api/activity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memberId: 'claude',
        status: 'WORKING',
        summary: '尝试在熔断期间派活',
      }),
    });
    assert.equal(blockedRes.status, 429);
    const blockedBody = await blockedRes.json();
    assert.equal(blockedBody.code, 'BUDGET_CIRCUIT_OPEN');

    // Human override raises limit by +400k (1,020k / 1,400k = 72.9% NORMAL) and resumes paused workers
    tick();
    const overrideRes = await fetch(`${baseUrl}/api/budget/override`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        extraTokens: 400_000,
        reason: '用户批准紧急加额完成本日发布',
      }),
    });
    assert.equal(overrideRes.status, 200);
    const overrideBody = await overrideRes.json();
    assert.equal(overrideBody.budget.tokenLimit, 1_400_000);
    assert.equal(overrideBody.budget.breakerState, 'NORMAL');
    assert.equal(overrideBody.budget.circuitOpen, false);

    const museResumed = overrideBody.snapshot.members.find((m) => m.profile.id === 'muse');
    assert.equal(museResumed.businessStatus, 'WORKING');
    assert.equal(museResumed.animationActive, true);
  });
});
