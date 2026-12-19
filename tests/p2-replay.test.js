import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDrillScenario,
  DRILL_SCENARIOS,
  reconstructSnapshotAtFrame,
} from '../shared/replayEngine.js';
import { resolveWorkstationAura } from '../shared/auraMap.js';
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

describe('P2: Drill Scenario Runner & Deterministic Event Replay Mode', () => {
  it('reconstructs drill-approval-chain frame-by-frame deterministically', () => {
    const drill = buildDrillScenario('drill-approval-chain');
    assert.equal(drill.isolated, true);
    assert.equal(drill.frames.length, 5);

    // Frame 2 (index 2): PUBLISH hard gate pending -> gemini WAITING_APPROVAL + amber aura
    const f2 = reconstructSnapshotAtFrame(drill.frames, 2);
    assert.equal(f2.isReplay, true);
    assert.equal(f2.widget.pendingApprovals, 1);
    const geminiWait = f2.members.find((m) => m.profile.id === 'gemini');
    assert.equal(geminiWait.businessStatus, 'WAITING_APPROVAL');
    assert.equal(resolveWorkstationAura(geminiWait).key, 'ATTENTION_AMBER');

    // Frame 3 (index 3): APPROVED -> pendingDrops to 0, gemini back to WORKING
    const f3 = reconstructSnapshotAtFrame(drill.frames, 3);
    assert.equal(f3.widget.pendingApprovals, 0);
    const geminiWork = f3.members.find((m) => m.profile.id === 'gemini');
    assert.equal(geminiWork.businessStatus, 'WORKING');

    // Frame 4 (index 4): Antigravity DONE + teal aura
    const f4 = reconstructSnapshotAtFrame(drill.frames, 4);
    const agDone = f4.members.find((m) => m.profile.id === 'antigravity');
    assert.equal(agDone.businessStatus, 'DONE');
    assert.equal(resolveWorkstationAura(agDone).key, 'DONE_TEAL');
  });

  it('reconstructs drill-stale-recovery across FRESH -> STALE_L1 -> STALE_L2 -> heartbeat FRESH', () => {
    const drill = buildDrillScenario('drill-stale-recovery');
    assert.equal(drill.frames.length, 4);

    const f0 = reconstructSnapshotAtFrame(drill.frames, 0).members.find((m) => m.profile.id === 'chatgpt');
    assert.equal(f0.freshnessTier, 'FRESH');
    assert.equal(f0.animationActive, true);

    const f1 = reconstructSnapshotAtFrame(drill.frames, 1).members.find((m) => m.profile.id === 'chatgpt');
    assert.equal(f1.freshnessTier, 'STALE_L1');
    assert.equal(f1.animationActive, false);
    assert.equal(resolveWorkstationAura(f1).key, 'STALE_DIM');

    const f2 = reconstructSnapshotAtFrame(drill.frames, 2).members.find((m) => m.profile.id === 'chatgpt');
    assert.equal(f2.freshnessTier, 'STALE_L2');
    assert.equal(f2.animationActive, false);
    assert.equal(resolveWorkstationAura(f2).key, 'CRITICAL_RED');

    const f3 = reconstructSnapshotAtFrame(drill.frames, 3).members.find((m) => m.profile.id === 'chatgpt');
    assert.equal(f3.freshnessTier, 'FRESH');
    assert.equal(f3.businessStatus, 'WORKING');
    assert.equal(f3.animationActive, true);
    assert.equal(resolveWorkstationAura(f3).key, 'ACTIVE_EMERALD');
  });

  it('reconstructs drill-budget-breaker across NORMAL -> WARN_80 -> TRIP_100 -> Override and never mutates live store', async () => {
    const { baseUrl } = await startServer();

    const beforeLive = await (await fetch(`${baseUrl}/api/state`)).json();
    const beforeEventTotal = beforeLive.eventBusMeta.totalEvents;

    // List scenarios
    const listRes = await fetch(`${baseUrl}/api/replay/scenarios`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.scenarios.length, DRILL_SCENARIOS.length);

    // Run drill-budget-breaker via API
    const drillRes = await fetch(`${baseUrl}/api/replay/drill/drill-budget-breaker`, {
      method: 'POST',
    });
    assert.equal(drillRes.status, 200);
    const drillBody = await drillRes.json();
    assert.equal(drillBody.frames.length, 4);

    // Verify frame 1 = WARNING_80, frame 2 = TRIPPED_100 + PAUSED_BUDGET, frame 3 = NORMAL resumed
    const f1 = reconstructSnapshotAtFrame(drillBody.frames, 1);
    assert.equal(f1.budget.breakerState, 'WARNING_80');

    const f2 = reconstructSnapshotAtFrame(drillBody.frames, 2);
    assert.equal(f2.budget.breakerState, 'TRIPPED_100');
    assert.equal(f2.members.find((m) => m.profile.id === 'muse').businessStatus, 'PAUSED_BUDGET');

    const f3 = reconstructSnapshotAtFrame(drillBody.frames, 3);
    assert.equal(f3.budget.breakerState, 'NORMAL');
    assert.equal(f3.members.find((m) => m.profile.id === 'muse').businessStatus, 'WORKING');

    // Live store MUST remain 100% untouched (strict isolation)
    const afterLive = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(afterLive.eventBusMeta.totalEvents, beforeEventTotal);
    assert.equal(afterLive.budget.tokensUsed, beforeLive.budget.tokensUsed);

    // Live timeline endpoint also works read-only
    const tlRes = await fetch(`${baseUrl}/api/replay/timeline`);
    assert.equal(tlRes.status, 200);
    const tlBody = await tlRes.json();
    assert.equal(tlBody.isolated, true);
    assert.equal(tlBody.frames.length, beforeEventTotal);
  });
});
