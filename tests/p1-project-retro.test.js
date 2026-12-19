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
    advance: (ms) => {
      clock += ms;
    },
  };
}

describe('P1-3: Project Filtering & Today Retrospective', () => {
  it('lists all 3 separated projects via GET /api/projects and filters /api/state?projectId=...', async () => {
    const { baseUrl } = await startServer();

    const projRes = await fetch(`${baseUrl}/api/projects`);
    assert.equal(projRes.status, 200);
    const { projects } = await projRes.json();
    assert.equal(projects.length, 3);
    const ids = projects.map((p) => p.id);
    assert.deepEqual(ids, ['proj-ai-team-space', 'proj-sisyphus-ai', 'proj-brand-rain']);

    // Filter state to proj-brand-rain
    const filteredRes = await fetch(`${baseUrl}/api/state?projectId=proj-brand-rain`);
    assert.equal(filteredRes.status, 200);
    const snap = await filteredRes.json();
    assert.equal(snap.activeProjectId, 'proj-brand-rain');
    assert.equal(snap.tasks.length, 1);
    assert.equal(snap.tasks[0].id, 'T-20261219-06');
    assert.equal(snap.approvals.length, 0);
    assert.equal(snap.notionInbox.length, 1);
    const doubao = snap.members.find((m) => m.profile.id === 'doubao');
    const muse = snap.members.find((m) => m.profile.id === 'muse');
    assert.equal(doubao.matchesProject, true);
    assert.equal(muse.matchesProject, false);
  });

  it('aggregates Today Retrospective strictly from real events and exports Notion-ready Markdown', async () => {
    const { baseUrl, advance } = await startServer();

    // Resolve one approval and record token usage so retrospective reflects real mutations
    advance(2_000);
    await fetch(`${baseUrl}/api/approvals/apr-001/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', note: '测试证据通过' }),
    });

    const retroRes = await fetch(`${baseUrl}/api/retrospective/today`);
    assert.equal(retroRes.status, 200);
    const retro = await retroRes.json();
    assert.equal(retro.projectId, 'ALL');
    assert.equal(retro.totals.deliveriesCount, 1);
    assert.equal(retro.totals.approvalsResolved, 1);
    assert.equal(retro.totals.approvalsPending, 1);
    assert.equal(retro.totals.tokensUsed, 420_000);
    assert.match(retro.markdown, /今日复盘/);
    assert.match(retro.markdown, /测试证据通过/);
    assert.match(retro.markdown, /Muse 核验后单点写入 Notion/);

    // Markdown format endpoint scoped to proj-sisyphus-ai
    const mdRes = await fetch(
      `${baseUrl}/api/retrospective/today?projectId=proj-sisyphus-ai&format=markdown`,
    );
    assert.equal(mdRes.status, 200);
    assert.match(mdRes.headers.get('content-type') ?? '', /text\/markdown/);
    const md = await mdRes.text();
    assert.match(md, /Sisyphus AI 项目/);
    assert.match(md, /60,000 tokens/);
  });
});
