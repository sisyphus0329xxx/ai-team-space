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

async function startTestServer(now) {
  let clock = now;
  const store = new TeamSpaceStore({ nowFn: () => clock });
  const { server } = createAppServer({ store });
  activeServer = server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    store,
    advanceTime: (ms) => {
      clock += ms;
    },
  };
}

describe('Base workspace: 7 members, >60s STALE, 5 modules, iPhone widget', () => {
  it('serves 7 members with Muse commander and >60s STALE stopping animation', async () => {
    const now = 1_766_160_000_000;
    const { baseUrl } = await startTestServer(now);

    const res = await fetch(`${baseUrl}/api/state`);
    assert.equal(res.status, 200);
    const snap = await res.json();

    assert.equal(snap.members.length, 7);
    const muse = snap.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.profile.isCaptain, true);
    assert.equal(muse.status, 'WORKING');
    assert.equal(muse.animationActive, true);

    // chatgpt seed timestamp is now - 95s (> 60s) => must be STALE with animation stopped
    const chatgpt = snap.members.find((m) => m.profile.id === 'chatgpt');
    assert.equal(chatgpt.isStale, true);
    assert.equal(chatgpt.status, 'STALE');
    assert.equal(chatgpt.animationActive, false);

    // Five modules invariants
    assert.ok(snap.digest.length <= 3, 'digest must be capped at 3');
    assert.ok(snap.handoffs.length >= 1, 'handoff chain present');
    assert.equal(snap.widget.pendingApprovals, 2);
  });

  it('enforces Notion single-point write by Muse only and Routine >=3 manual runs gate', async () => {
    const { baseUrl } = await startTestServer(1_766_160_000_000);

    const denied = await fetch(`${baseUrl}/api/inbox/inbox-001/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actorId: 'doubao' }),
    });
    assert.equal(denied.status, 403);

    const ok = await fetch(`${baseUrl}/api/inbox/inbox-001/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actorId: 'muse' }),
    });
    assert.equal(ok.status, 200);

    const blockedRoutine = await fetch(`${baseUrl}/api/routines/rtn-002/promote`, {
      method: 'POST',
    });
    assert.equal(blockedRoutine.status, 400);
  });

  it('updates live member state via POST /api/activity and serves static UI + /api/widget', async () => {
    const { baseUrl } = await startTestServer(1_766_160_000_000);

    const postRes = await fetch(`${baseUrl}/api/activity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memberId: 'chatgpt',
        status: 'WORKING',
        summary: '恢复 Notion 只读检索心跳',
      }),
    });
    assert.equal(postRes.status, 201);
    const { snapshot } = await postRes.json();
    const chatgpt = snapshot.members.find((m) => m.profile.id === 'chatgpt');
    assert.equal(chatgpt.isStale, false);
    assert.equal(chatgpt.status, 'WORKING');
    assert.equal(chatgpt.animationActive, true);

    const widgetRes = await fetch(`${baseUrl}/api/widget`);
    assert.equal(widgetRes.status, 200);
    const widget = await widgetRes.json();
    assert.equal(widget.staleMembers, 0);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /AI 团队空间/);
  });
});
