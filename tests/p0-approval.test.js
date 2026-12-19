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
  const store = new TeamSpaceStore({ nowFn: () => now });
  const { server } = createAppServer({ store });
  activeServer = server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, store };
}

describe('P0-3: Centralized Approval Queue & Drawer Disposition', () => {
  it('queries pending approvals by category/requester and creates new MONEY hard-gate item', async () => {
    const { baseUrl } = await startServer();

    const listRes = await fetch(`${baseUrl}/api/approvals?status=PENDING&category=PUBLISH`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.pendingCount, 2);
    assert.equal(listBody.approvals.length, 1);
    assert.equal(listBody.approvals[0].id, 'apr-001');

    // Create MONEY hard-gate request
    const createRes = await fetch(`${baseUrl}/api/approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'apr-money-1',
        title: '采购云端 GPU 推理额度 $50',
        category: 'MONEY',
        requesterId: 'antigravity',
        taskId: 'T-20261219-09',
        summary: '涉及真实资金支出，触发 MONEY 硬闸门',
        irreversibleImpact: '账户扣费 $50',
        rollbackPoint: '取消采购单',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.approval.riskLevel, 'CRITICAL');
    const ag = created.snapshot.members.find((m) => m.profile.id === 'antigravity');
    assert.equal(ag.businessStatus, 'WAITING_APPROVAL');
  });

  it('requires note on CHANGES_REQUESTED, blocks double resolution with 409, and unblocks requester on APPROVED', async () => {
    const { baseUrl } = await startServer();

    // CHANGES_REQUESTED without note -> 400
    const missingNote = await fetch(`${baseUrl}/api/approvals/apr-002/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'CHANGES_REQUESTED', note: '' }),
    });
    assert.equal(missingNote.status, 400);

    // CHANGES_REQUESTED with note -> 200 & sets requester to NEEDS_YOU
    const changesOk = await fetch(`${baseUrl}/api/approvals/apr-002/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'CHANGES_REQUESTED', note: '请移除内部项目代号后再发 Free 端' }),
    });
    assert.equal(changesOk.status, 200);
    const changesBody = await changesOk.json();
    assert.equal(changesBody.approval.status, 'CHANGES_REQUESTED');
    const grok = changesBody.snapshot.members.find((m) => m.profile.id === 'grok');
    assert.equal(grok.businessStatus, 'NEEDS_YOU');

    // Double-resolution must return 409 Conflict
    const dupRes = await fetch(`${baseUrl}/api/approvals/apr-002/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED' }),
    });
    assert.equal(dupRes.status, 409);

    // Approve apr-001 -> unblocks gemini back to WORKING
    const approveRes = await fetch(`${baseUrl}/api/approvals/apr-001/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', note: '测试证据齐全，准予发布' }),
    });
    assert.equal(approveRes.status, 200);
    const approveBody = await approveRes.json();
    const gemini = approveBody.snapshot.members.find((m) => m.profile.id === 'gemini');
    assert.equal(gemini.businessStatus, 'WORKING');
  });

  it('supports atomic batch disposition via POST /api/approvals/batch', async () => {
    const { baseUrl } = await startServer();

    const batchRes = await fetch(`${baseUrl}/api/approvals/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ids: ['apr-001', 'apr-002'],
        decision: 'APPROVED',
        note: '统一批量核验放行',
      }),
    });
    assert.equal(batchRes.status, 200);
    const body = await batchRes.json();
    assert.equal(body.results.length, 2);
    assert.ok(body.results.every((r) => r.ok && r.status === 'APPROVED'));
    assert.equal(body.snapshot.widget.pendingApprovals, 0);
  });
});
