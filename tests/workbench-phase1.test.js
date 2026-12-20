import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createAppServer, MAX_CONCURRENT_SSE, SSE_HEARTBEAT_INTERVAL_MS } from '../server/app.js';
import { COMPACTION_KEEP_EVENTS, SNAPSHOT_INTERVAL } from '../server/eventLog.js';
import { TeamSpaceStore } from '../server/store.js';
import { McpAuthManager } from '../server/mcpAuth.js';
import { executeMcpTool } from '../server/mcpTools.js';
import { createTeamEvent } from '../shared/eventSchema.js';
import { APPROVAL_EXPIRY_MS, OWNER_ONLY_CATEGORIES } from '../shared/approvals.js';
import { normalizeTaskState, TASK_STATES } from '../shared/taskStates.js';
import { STUCK_THRESHOLD_MS } from '../shared/stateMachine.js';

const openResources = [];
const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-wb-phase1-'));
  tempDirs.push(dir);
  return dir;
}

function trackCleanup(fn) {
  openResources.push(fn);
}

afterEach(async () => {
  while (openResources.length > 0) {
    const fn = openResources.pop();
    try {
      await fn();
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

async function startServer(options = {}) {
  let clock = options.now ?? 1_766_160_000_000;
  const store =
    options.store ??
    new TeamSpaceStore({
      nowFn: () => clock,
      ...(options.storeOptions ?? {}),
    });
  const app = createAppServer({
    store,
    basicAuth: options.basicAuth,
    maxSseConnections: options.maxSseConnections,
    sseHeartbeatMs: options.sseHeartbeatMs,
    mcpTokens: options.mcpTokens ?? {
      muse: 'tok-muse',
      claude: 'tok-claude',
      gemini: 'tok-gemini',
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  trackCleanup(() => new Promise((resolve) => app.server.close(resolve)));
  const { port } = app.server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    store,
    app,
    advance: (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
}

function openRawSse(port, targetPath = '/api/stream', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: targetPath,
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          ...headers,
        },
      },
      (res) => {
        res.setEncoding('utf8');
        trackCleanup(() => {
          req.destroy();
          res.destroy();
        });
        resolve({ req, res });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function waitForSseData(res, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for SSE data. Buffer:\n${buffer}`));
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk) => {
      buffer += chunk;
      if (predicate(buffer)) {
        cleanup();
        resolve(buffer);
      }
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      res.off('data', onData);
      res.off('error', onError);
    };
    res.on('data', onData);
    res.on('error', onError);
  });
}

function rawGet(port, targetPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: targetPath,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Workbench Phase 1: Event Backbone', () => {
  it('exposes required Phase 1 default constants', () => {
    assert.equal(SNAPSHOT_INTERVAL, 500);
    assert.equal(COMPACTION_KEEP_EVENTS, 2000);
    assert.equal(SSE_HEARTBEAT_INTERVAL_MS, 18_000);
    assert.equal(MAX_CONCURRENT_SSE, 8);
    assert.equal(APPROVAL_EXPIRY_MS, 24 * 60 * 60 * 1000);
    assert.equal(STUCK_THRESHOLD_MS, 90_000);
    assert.deepEqual(OWNER_ONLY_CATEGORIES, [
      'spend',
      'publish',
      'send',
      'install',
      'permission',
    ]);
    assert.deepEqual(TASK_STATES, [
      'queued',
      'running',
      'needs_owner',
      'done',
      'failed',
    ]);
  });

  it('appends events to $AI_TEAM_SPACE_DATA/events.jsonl with monotonic seq under lock and reloads cleanly', async () => {
    const dataDir = makeTempDir();
    let clock = 1_766_160_000_000;
    const store1 = new TeamSpaceStore({
      dataDir,
      nowFn: () => clock,
    });

    const eventLogPath = path.join(dataDir, 'events.jsonl');
    assert.equal(fs.existsSync(eventLogPath), true);

    const publishResults = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        store1.eventBus.publishAsync(
          createTeamEvent({
            event_id: `evt-async-${i + 1}`,
            idempotency_key: `idem-async-${i + 1}`,
            ts: clock + i,
            type: 'agent.heartbeat',
            channel: 'captain_sync',
            actor_id: 'muse',
            member_id: 'muse',
            task_id: `T-ASYNC-${i + 1}`,
            summary: `async heartbeat ${i + 1}`,
            payload: { index: i + 1 },
          }),
          { silent: true },
        ),
      ),
    );

    const asyncSeqs = publishResults.map((r) => r.event.seq);
    for (let i = 1; i < asyncSeqs.length; i += 1) {
      assert.equal(asyncSeqs[i], asyncSeqs[i - 1] + 1);
    }

    const lines = fs
      .readFileSync(eventLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(lines.length, store1.eventBus.lastSeq);
    for (let i = 0; i < lines.length; i += 1) {
      const evt = lines[i];
      assert.equal(evt.seq, i + 1);
      assert.equal(typeof evt.ts, 'number');
      assert.equal(typeof evt.actor, 'string');
      assert.equal(typeof evt.kind, 'string');
      assert.equal(typeof evt.payload, 'object');
    }

    // Reload from disk and verify monotonic seq continues without resetting
    const lastSeqBefore = store1.eventBus.lastSeq;
    const store2 = new TeamSpaceStore({
      dataDir,
      nowFn: () => clock + 1000,
    });
    assert.equal(store2.eventBus.lastSeq, lastSeqBefore);

    const next = store2.publishEvent(
      createTeamEvent({
        event_id: 'evt-after-reload',
        idempotency_key: 'idem-after-reload',
        ts: clock + 1000,
        type: 'agent.heartbeat',
        channel: 'captain_sync',
        actor_id: 'muse',
        member_id: 'muse',
        summary: 'heartbeat after reload',
        payload: {},
      }),
    );
    assert.equal(next.event.seq, lastSeqBefore + 1);
  });

  it('supports GET /api/events?since=<seq> replay in ascending seq order, validates since, and gzips JSON responses', async () => {
    const { baseUrl, port, store, now } = await startServer();
    const baseSeq = store.eventBus.lastSeq;

    for (let i = 1; i <= 3; i += 1) {
      store.publishEvent(
        createTeamEvent({
          event_id: `evt-replay-${i}`,
          idempotency_key: `idem-replay-${i}`,
          ts: now() + i * 10,
          type: 'agent.heartbeat',
          channel: 'captain_sync',
          actor_id: 'claude',
          member_id: 'claude',
          summary: `replay event ${i}`,
          payload: { step: i },
        }),
      );
    }

    const bad = await fetch(`${baseUrl}/api/events?since=not-a-number`);
    assert.equal(bad.status, 400);

    const res = await fetch(`${baseUrl}/api/events?since=${baseSeq}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.resyncRequired, false);
    assert.equal(body.events.length, 3);
    assert.deepEqual(
      body.events.map((e) => e.seq),
      [baseSeq + 1, baseSeq + 2, baseSeq + 3],
    );

    // Verify gzip compression when client sends Accept-Encoding: gzip
    const gz = await rawGet(port, `/api/events?since=${baseSeq}`, {
      'Accept-Encoding': 'gzip',
    });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.match(String(gz.headers.vary ?? ''), /accept-encoding/i);
    const decoded = JSON.parse(zlib.gunzipSync(gz.body).toString('utf8'));
    assert.equal(decoded.events.length, 3);
    assert.equal(decoded.resyncRequired, false);
  });

  it('writes snapshots, compacts events.jsonl, preserves member/budget projections, and forces full resync for stale since/Last-Event-ID', async () => {
    const dataDir = makeTempDir();
    const { baseUrl, port, store, now } = await startServer({
      storeOptions: {
        dataDir,
        snapshotInterval: 5,
        compactionKeep: 10,
      },
    });

    const initialBudget = store.getBudgetState().tokensUsed;
    for (let i = 1; i <= 15; i += 1) {
      store.publishEvent(
        createTeamEvent({
          event_id: `evt-cmp-${i}`,
          idempotency_key: `idem-cmp-${i}`,
          ts: now() + i,
          type: 'budget.usage_recorded',
          channel: 'budget_guard',
          actor_id: 'system',
          member_id: 'muse',
          summary: `usage ${i}`,
          payload: { tokens: 100 },
        }),
      );
    }

    const snapshotPath = path.join(dataDir, 'snapshot.json');
    const eventLogPath = path.join(dataDir, 'events.jsonl');
    assert.equal(fs.existsSync(snapshotPath), true);

    const logLines = fs.readFileSync(eventLogPath, 'utf8').trim().split('\n');
    assert.equal(logLines.length, 10);

    const compactedThrough = store.eventBus.compactedThroughSeq;
    assert.ok(compactedThrough > 0);
    assert.equal(store.getBudgetState().tokensUsed, initialBudget + 1500);

    // Older since triggers full resync
    const resyncRes = await fetch(`${baseUrl}/api/events?since=1`);
    assert.equal(resyncRes.status, 200);
    assert.equal(resyncRes.headers.get('x-resync-required'), 'true');
    const resyncBody = await resyncRes.json();
    assert.equal(resyncBody.resyncRequired, true);
    assert.equal(resyncBody.resync, true);
    assert.ok(resyncBody.snapshot);
    assert.equal(resyncBody.snapshot.budget.tokensUsed, initialBudget + 1500);

    // Catching up from compactedThroughSeq succeeds without resync
    const okRes = await fetch(`${baseUrl}/api/events?since=${compactedThrough}`);
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.resyncRequired, false);
    assert.equal(okBody.events.length, 10);

    // SSE with stale Last-Event-ID sends event: resync with full snapshot
    const { res: sseRes } = await openRawSse(port, '/api/stream', {
      'Last-Event-ID': '1',
    });
    const sseText = await waitForSseData(sseRes, (buf) => buf.includes('event: resync'));
    assert.match(sseText, /event: resync/);
    assert.match(sseText, /"resync":true/);

    // Reload from compacted snapshot + jsonl preserves compactedThroughSeq and budget total
    const reloaded = new TeamSpaceStore({
      dataDir,
      snapshotInterval: 5,
      compactionKeep: 10,
      nowFn: () => now() + 5000,
    });
    assert.equal(reloaded.eventBus.compactedThroughSeq, compactedThrough);
    assert.equal(reloaded.getBudgetState().tokensUsed, initialBudget + 1500);
    assert.equal(reloaded.getMemberProjection('muse').businessStatus, 'WORKING');
  });

  it('triggers snapshot at 500 and compaction keeping last 2000 events with default thresholds', () => {
    const store = new TeamSpaceStore({ nowFn: () => 1_766_160_000_000 });
    for (let i = 1; i <= 2050; i += 1) {
      store.eventBus.publish(
        createTeamEvent({
          event_id: `evt-bulk-${i}`,
          idempotency_key: `idem-bulk-${i}`,
          ts: 1_766_160_000_000 + i,
          type: 'agent.heartbeat',
          channel: 'captain_sync',
          actor_id: 'muse',
          member_id: 'muse',
          summary: `bulk ${i}`,
          payload: {},
        }),
        { silent: true },
      );
    }
    const meta = store.eventBus.getMeta();
    assert.equal(meta.retainedEvents, 2000);
    assert.ok(meta.snapshotCount >= 4);
    assert.ok(meta.compactedThroughSeq >= 50);
    const replay = store.replayEventsSince(1);
    assert.equal(replay.resyncRequired, true);
  });

  it('replays missed events on SSE Last-Event-ID then delivers live events, sends heartbeat comment, and caps concurrent SSE at 8', async () => {
    const { port, store, now } = await startServer({
      sseHeartbeatMs: 60,
    });
    const baseSeq = store.eventBus.lastSeq;

    // Publish 2 events before connecting
    store.publishEvent(
      createTeamEvent({
        event_id: 'evt-sse-pre-1',
        idempotency_key: 'idem-sse-pre-1',
        ts: now() + 1,
        type: 'agent.heartbeat',
        channel: 'captain_sync',
        actor_id: 'gemini',
        member_id: 'gemini',
        summary: 'pre 1',
        payload: {},
      }),
    );
    store.publishEvent(
      createTeamEvent({
        event_id: 'evt-sse-pre-2',
        idempotency_key: 'idem-sse-pre-2',
        ts: now() + 2,
        type: 'agent.heartbeat',
        channel: 'captain_sync',
        actor_id: 'gemini',
        member_id: 'gemini',
        summary: 'pre 2',
        payload: {},
      }),
    );

    const { res } = await openRawSse(port, '/api/events', {
      'Last-Event-ID': String(baseSeq),
    });

    const replayed = await waitForSseData(
      res,
      (buf) => buf.includes('pre 1') && buf.includes('pre 2'),
    );
    assert.match(replayed, new RegExp(`id: ${baseSeq + 1}`));
    assert.match(replayed, new RegExp(`id: ${baseSeq + 2}`));

    // Live event arrives after replay
    const liveWait = waitForSseData(
      res,
      (buf) => buf.includes('live 3') && buf.includes(': heartbeat '),
    );
    store.publishEvent(
      createTeamEvent({
        event_id: 'evt-sse-live-3',
        idempotency_key: 'idem-sse-live-3',
        ts: now() + 3,
        type: 'agent.heartbeat',
        channel: 'captain_sync',
        actor_id: 'gemini',
        member_id: 'gemini',
        summary: 'live 3',
        payload: {},
      }),
    );
    const liveAndBeat = await liveWait;
    assert.match(liveAndBeat, /: heartbeat \d+/);

    // Cap concurrent SSE at 8 (1 already open -> open 7 more, 9th must get 429)
    const extra = [];
    for (let i = 0; i < 7; i += 1) {
      const conn = await openRawSse(port, '/api/stream');
      assert.equal(conn.res.statusCode, 200);
      extra.push(conn);
    }

    const overflow = await openRawSse(port, '/api/stream');
    assert.equal(overflow.res.statusCode, 429);
    overflow.res.destroy();
    overflow.req.destroy();

    // Closing one frees a slot
    const closed = extra.pop();
    await new Promise((resolve) => {
      closed.res.on('close', resolve);
      closed.req.destroy();
      closed.res.destroy();
    });
    const replacement = await openRawSse(port, '/api/stream');
    assert.equal(replacement.res.statusCode, 200);
  });

  it('deduplicates post_event and request_approval by idempotency_key without creating duplicates', async () => {
    const { baseUrl, store, now } = await startServer();
    const auth = new McpAuthManager({
      tokens: { claude: 'tok-claude', muse: 'tok-muse' },
      nowFn: now,
    });
    const claude = auth.verifyToken('tok-claude');

    const evt1 = executeMcpTool(
      'post_event',
      {
        type: 'agent.heartbeat',
        summary: 'first post',
        idempotency_key: 'wb-evt-idem-1',
      },
      { store, auth, principal: claude },
    );
    const evt2 = executeMcpTool(
      'post_event',
      {
        type: 'agent.heartbeat',
        summary: 'duplicate retry',
        idempotencyKey: 'wb-evt-idem-1',
      },
      { store, auth, principal: claude },
    );
    assert.equal(evt1.deduplicated, false);
    assert.equal(evt2.deduplicated, true);
    assert.equal(evt2.event.event_id, evt1.event.event_id);
    assert.equal(evt2.event.seq, evt1.event.seq);

    const beforeCount = store.approvals.length;
    const apr1 = executeMcpTool(
      'request_approval',
      {
        category: 'spend',
        title: 'Purchase test credit',
        summary: 'Need owner sign-off',
        idempotency_key: 'wb-apr-idem-1',
      },
      { store, auth, principal: claude },
    );
    const apr2 = executeMcpTool(
      'request_approval',
      {
        category: 'spend',
        title: 'Purchase test credit retry',
        summary: 'Retry should return original',
        idempotencyKey: 'wb-apr-idem-1',
      },
      { store, auth, principal: claude },
    );
    assert.equal(apr1.deduplicated, false);
    assert.equal(apr2.deduplicated, true);
    assert.equal(apr2.approval.id, apr1.approval.id);
    assert.equal(apr1.approval.category, 'spend');
    assert.equal(apr1.approval.ownerOnlyCategory, 'spend');
    assert.equal(store.approvals.length, beforeCount + 1);

    // HTTP POST /api/approvals idempotency
    const httpApr1 = await fetch(`${baseUrl}/api/approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: 'install',
        title: 'Install local tool',
        requesterId: 'claude',
        idempotency_key: 'wb-http-apr-1',
      }),
    });
    assert.equal(httpApr1.status, 201);
    const httpBody1 = await httpApr1.json();

    const httpApr2 = await fetch(`${baseUrl}/api/approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: 'install',
        title: 'Install local tool retry',
        requesterId: 'claude',
        idempotency_key: 'wb-http-apr-1',
      }),
    });
    assert.equal(httpApr2.status, 200);
    const httpBody2 = await httpApr2.json();
    assert.equal(httpBody2.deduplicated, true);
    assert.equal(httpBody2.approval.id, httpBody1.approval.id);
    assert.equal(store.approvals.length, beforeCount + 2);
  });

  it('maps simplified task states backward-compatibly and keeps get_state/list_tasks shapes additive', () => {
    assert.equal(normalizeTaskState('IN_PROGRESS'), 'running');
    assert.equal(normalizeTaskState('WAITING_APPROVAL'), 'needs_owner');
    assert.equal(normalizeTaskState('DELIVERED'), 'done');
    assert.equal(normalizeTaskState('QUEUED'), 'queued');
    assert.equal(normalizeTaskState('FAILED'), 'failed');

    const now = 1_766_160_000_000;
    const store = new TeamSpaceStore({ nowFn: () => now });
    store.tasks.push(
      { id: 'T-Q', title: 'queued task', ownerId: 'claude', status: 'QUEUED', updatedAt: now },
      { id: 'T-F', title: 'failed task', ownerId: 'claude', status: 'FAILED', updatedAt: now },
    );
    const auth = new McpAuthManager({ tokens: { muse: 'tok-muse' }, nowFn: () => now });
    const muse = auth.verifyToken('tok-muse');

    const state = executeMcpTool('get_state', {}, { store, auth, principal: muse });
    assert.deepEqual(state.taskStates, TASK_STATES);
    assert.deepEqual(state.ownerOnlyCategories, OWNER_ONLY_CATEGORIES);
    assert.equal(typeof state.members[0].stuck, 'boolean');

    const listed = executeMcpTool('list_tasks', { state: 'running' }, { store, auth, principal: muse });
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.tasks[0].status, 'IN_PROGRESS');
    assert.equal(listed.tasks[0].state, 'running');
    assert.equal(listed.summaryByState.running, 1);

    const allListed = executeMcpTool('list_tasks', {}, { store, auth, principal: muse });
    assert.equal(allListed.summaryByState.queued, 1);
    assert.equal(allListed.summaryByState.running, 1);
    assert.equal(allListed.summaryByState.needs_owner, 1);
    assert.equal(allListed.summaryByState.done, 1);
    assert.equal(allListed.summaryByState.failed, 1);
  });

  it('expires unanswered approvals after 24h to REJECTED (never auto-approve) and records approval.expired', async () => {
    const { baseUrl, store, advance } = await startServer();

    for (const cat of OWNER_ONLY_CATEGORIES) {
      store.createApproval({
        category: cat,
        title: `Owner-only ${cat}`,
        requesterId: 'claude',
      });
    }

    const testApr = store.createApproval({
      id: 'apr-exp-test',
      category: 'permission',
      title: 'Grant temporary write permission',
      requesterId: 'gemini',
      taskId: 'T-20261219-02',
    });

    // Just before 24h: remains PENDING
    advance(APPROVAL_EXPIRY_MS - 1);
    assert.equal(store.approvals.find((a) => a.id === testApr.id).status, 'PENDING');
    store.expirePendingApprovals();
    assert.equal(store.approvals.find((a) => a.id === testApr.id).status, 'PENDING');

    // At 24h: expires to REJECTED and records approval.expired event
    advance(1);
    const expired = store.expirePendingApprovals();
    assert.ok(expired.some((a) => a.id === testApr.id));

    const updated = store.approvals.find((a) => a.id === testApr.id);
    assert.equal(updated.status, 'REJECTED');
    assert.equal(updated.expired, true);
    assert.equal(updated.resolutionReason, 'EXPIRED_24H');

    const expEvt = store.eventBus
      .getAll()
      .find((e) => e.type === 'approval.expired' && e.payload.approval_id === testApr.id);
    assert.ok(expEvt);
    assert.equal(expEvt.payload.decision, 'REJECTED');
    assert.equal(expEvt.payload.auto_approved, false);

    // Expired approval can never be approved afterwards
    const lateApprove = await fetch(`${baseUrl}/api/approvals/${testApr.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED' }),
    });
    assert.equal(lateApprove.status, 409);
  });

  it('derives stuck=true only when running/WORKING activity is older than 90s and clears on heartbeat', async () => {
    const { baseUrl, advance } = await startServer();

    // muse seed is WORKING at t0 - 8s
    advance(82_000); // age = 90_000ms (not > 90s)
    let snap = await (await fetch(`${baseUrl}/api/state`)).json();
    let muse = snap.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.stuck, false);
    assert.equal(muse.stuckSince, null);

    advance(1); // age = 90_001ms (> 90s)
    snap = await (await fetch(`${baseUrl}/api/state`)).json();
    muse = snap.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.stuck, true);
    assert.equal(typeof muse.stuckSince, 'number');
    assert.ok(snap.widget.stuckMembers >= 1);

    // Non-running states (claude IDLE, gemini WAITING_APPROVAL, doubao DONE) stay stuck=false even past 90s
    const claude = snap.members.find((m) => m.profile.id === 'claude');
    const gemini = snap.members.find((m) => m.profile.id === 'gemini');
    const doubao = snap.members.find((m) => m.profile.id === 'doubao');
    assert.equal(claude.stuck, false);
    assert.equal(gemini.stuck, false);
    assert.equal(doubao.stuck, false);

    // Heartbeat clears stuck flag
    await fetch(`${baseUrl}/api/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 'muse' }),
    });
    snap = await (await fetch(`${baseUrl}/api/state`)).json();
    muse = snap.members.find((m) => m.profile.id === 'muse');
    assert.equal(muse.stuck, false);
    assert.equal(muse.businessStatus, 'WORKING');
  });

  it('rejects unauthenticated requests to /api/events and dashboard routes when Basic Auth is enabled', async () => {
    const { baseUrl } = await startServer({
      basicAuth: { username: 'owner', password: 'secret-password' },
    });

    const protectedPaths = [
      { path: '/api/events', method: 'GET' },
      { path: '/api/events?since=0', method: 'GET' },
      { path: '/api/events', method: 'POST' },
      { path: '/api/stream', method: 'GET' },
      { path: '/api/state', method: 'GET' },
      { path: '/', method: 'GET' },
    ];

    for (const target of protectedPaths) {
      const res = await fetch(`${baseUrl}${target.path}`, {
        method: target.method,
        ...(target.method === 'POST'
          ? { headers: { 'Content-Type': 'application/json' }, body: '{}' }
          : {}),
      });
      assert.equal(res.status, 401, `${target.method} ${target.path} must reject unauthenticated`);
      assert.match(String(res.headers.get('www-authenticate') ?? ''), /^Basic/i);
    }

    // Wrong password rejected
    const badBasic = await fetch(`${baseUrl}/api/events`, {
      headers: {
        Authorization: `Basic ${Buffer.from('owner:wrong').toString('base64')}`,
      },
    });
    assert.equal(badBasic.status, 401);

    // Bearer token rejected on Basic-protected /api/events
    const bearerRes = await fetch(`${baseUrl}/api/events`, {
      headers: { Authorization: 'Bearer tok-muse' },
    });
    assert.equal(bearerRes.status, 401);

    // Valid Basic Auth succeeds
    const okRes = await fetch(`${baseUrl}/api/events?since=0`, {
      headers: {
        Authorization: `Basic ${Buffer.from('owner:secret-password').toString('base64')}`,
      },
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.resyncRequired, false);
    assert.ok(Array.isArray(body.events));
  });
});
