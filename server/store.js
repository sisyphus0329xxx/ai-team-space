import fs from 'node:fs';
import path from 'node:path';
import { TEAM_ROSTER, VALID_MEMBER_IDS } from '../shared/roster.js';
import {
  createTeamEvent,
  DEFAULT_PROJECT_ID,
  normalizeLegacyActivity,
} from '../shared/eventSchema.js';
import {
  assertValidTransition,
  projectMemberState,
  STALE_THRESHOLDS_MS,
} from '../shared/stateMachine.js';
import { EventBus } from './eventBus.js';
import { createInitialSeed } from './seed.js';

export const STALE_THRESHOLD_MS = STALE_THRESHOLDS_MS.L1_SOFT;
export const MAX_DIGEST_ITEMS = 3;

export class TeamSpaceStore {
  constructor(options = {}) {
    this.persistPath = options.persistPath;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.listeners = new Set();
    this.eventBus = new EventBus();
    this.approvals = [];
    this.tasks = [];
    this.handoffs = [];
    this.digest = [];
    this.routines = [];
    this.notionInbox = [];
    this.loadOrSeed();
  }

  loadOrSeed() {
    if (this.persistPath && fs.existsSync(this.persistPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8'));
        const normalizedEvents = (parsed.events ?? []).map((e) =>
          e.schema_version === '1.0' ? e : normalizeLegacyActivity(e, this.nowFn()),
        );
        this.eventBus = new EventBus(normalizedEvents);
        this.approvals = parsed.approvals ?? [];
        this.tasks = parsed.tasks ?? [];
        this.handoffs = parsed.handoffs ?? [];
        this.digest = (parsed.digest ?? []).slice(0, MAX_DIGEST_ITEMS);
        this.routines = parsed.routines ?? [];
        this.notionInbox = parsed.notionInbox ?? [];
        return;
      } catch {
        // Fallback to seed on unreadable state
      }
    }
    const seed = createInitialSeed(this.nowFn());
    this.eventBus = new EventBus(seed.events);
    this.approvals = seed.approvals;
    this.tasks = seed.tasks;
    this.handoffs = seed.handoffs;
    this.digest = seed.digest.slice(0, MAX_DIGEST_ITEMS);
    this.routines = seed.routines;
    this.notionInbox = seed.notionInbox;
    this.persist();
  }

  persist() {
    if (!this.persistPath) return;
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    const tmp = `${this.persistPath}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          events: this.eventBus.getAll(),
          approvals: this.approvals,
          tasks: this.tasks,
          handoffs: this.handoffs,
          digest: this.digest,
          routines: this.routines,
          notionInbox: this.notionInbox,
        },
        null,
        2,
      ),
      'utf-8',
    );
    fs.renameSync(tmp, this.persistPath);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify() {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  /**
   * Canonical v1.0 event ingestion endpoint with FSM transition guard.
   */
  publishEvent(rawEvent) {
    if (
      rawEvent &&
      rawEvent.type === 'agent.status_changed' &&
      rawEvent.member_id &&
      rawEvent.payload?.status
    ) {
      const currentSnap = this.getMemberProjection(rawEvent.member_id);
      if (currentSnap) {
        assertValidTransition(currentSnap.businessStatus, rawEvent.payload.status, {
          budgetOverride: Boolean(rawEvent.payload.budget_override),
        });
      }
    }
    const result = this.eventBus.publish(rawEvent);
    if (!result.deduplicated) {
      this.persist();
      this.notify();
    }
    return result;
  }

  sendHeartbeat(memberId, summary = '心跳保活确认（维持当前业务状态）') {
    const now = this.nowFn();
    const current = this.getMemberProjection(memberId);
    const evt = createTeamEvent({
      ts: now,
      type: 'agent.heartbeat',
      channel: 'captain_sync',
      actor_id: 'muse',
      member_id: memberId,
      project_id: current?.currentProjectId ?? DEFAULT_PROJECT_ID,
      task_id: current?.currentTaskId ?? null,
      source_ref: `heartbeat:${memberId}:${now}`,
      summary,
      payload: { recovered_from: current?.freshnessTier ?? 'FRESH' },
    });
    return this.publishEvent(evt).event;
  }

  evaluateStaleEscalations(atTime) {
    const now = atTime ?? this.nowFn();
    const emitted = [];
    for (const profile of TEAM_ROSTER) {
      const member = this.getMemberProjection(profile.id, now);
      if (!member.requiresEscalation) continue;
      const idemKey = `stale-escalate:${profile.id}:${member.lastEventAt}:${member.freshnessTier}`;
      const res = this.eventBus.publish(
        createTeamEvent({
          event_id: `evt-stale-${profile.id}-${member.freshnessTier}-${now}`,
          idempotency_key: idemKey,
          ts: now,
          type: 'agent.stale_escalated',
          channel: 'system',
          actor_id: 'system',
          member_id: profile.id,
          project_id: member.currentProjectId,
          task_id: member.currentTaskId,
          source_ref: `stale_fsm:${member.freshnessTier}`,
          summary: `${profile.name} 进入 ${member.freshnessLabel}（业务态：${member.businessStatus}，距上次事件 ${member.staleAgeSec}s）`,
          payload: {
            freshness_tier: member.freshnessTier,
            business_status: member.businessStatus,
            stale_age_sec: member.staleAgeSec,
          },
        }),
        { silent: true },
      );
      if (!res.deduplicated) emitted.push(res.event);
    }
    if (emitted.length > 0) {
      this.persist();
    }
    return emitted;
  }

  getMemberProjection(memberId, atTime) {
    const profile = TEAM_ROSTER.find((m) => m.id === memberId);
    if (!profile) return null;
    const now = atTime ?? this.nowFn();
    const memberEvents = this.eventBus.getAll().filter((e) => e.member_id === memberId);
    return projectMemberState(profile, memberEvents, now);
  }

  /**
   * Backward-compatible setActivity adapter normalizing into canonical TeamEvent v1.0.
   */
  setActivity(input) {
    const canonical = normalizeLegacyActivity(input, this.nowFn());
    const result = this.publishEvent(canonical);
    return result.event;
  }

  queryEvents(filters = {}) {
    return this.eventBus.query(filters);
  }

  resolveApproval(approvalId, decision, note = '') {
    const item = this.approvals.find((a) => a.id === approvalId);
    if (!item) {
      const err = new Error(`Approval not found: ${approvalId}`);
      err.statusCode = 404;
      throw err;
    }
    if (item.status !== 'PENDING') {
      const err = new Error(`Approval already resolved: ${item.status}`);
      err.statusCode = 409;
      throw err;
    }
    const now = this.nowFn();
    item.status = decision;
    item.resolvedAt = now;
    item.resolvedBy = 'user';
    item.resolutionNote = note;

    const task = this.tasks.find((t) => t.id === item.taskId);
    if (task) {
      task.status = decision === 'APPROVED' ? 'IN_PROGRESS' : 'WAITING_APPROVAL';
      task.updatedAt = now;
    }

    this.eventBus.publish(
      createTeamEvent({
        event_id: `evt-apr-${approvalId}-${now}`,
        idempotency_key: `approval-resolve:${approvalId}:${decision}`,
        ts: now,
        type: 'approval.resolved',
        channel: 'approval_gate',
        actor_id: 'user',
        member_id: item.requesterId,
        project_id: item.projectId ?? DEFAULT_PROJECT_ID,
        task_id: item.taskId,
        source_ref: `approval_gate:${approvalId}`,
        summary:
          decision === 'APPROVED'
            ? `审批已通过：${item.title}`
            : `审批已拒绝：${item.title}${note ? `（${note}）` : ''}`,
        payload: {
          approval_id: approvalId,
          decision,
          note,
          status: decision === 'APPROVED' ? 'WORKING' : 'IDLE',
        },
      }),
    );

    this.persist();
    this.notify();
    return item;
  }

  submitNotionInbox(input) {
    if (!VALID_MEMBER_IDS.has(input.authorId)) {
      throw new Error(`Unknown authorId: ${input.authorId}`);
    }
    const now = this.nowFn();
    const item = {
      id: `inbox-${now}-${Math.random().toString(36).slice(2, 6)}`,
      authorId: input.authorId,
      projectId: input.projectId ?? DEFAULT_PROJECT_ID,
      title: String(input.title ?? '').trim() || '未命名草稿',
      excerpt: String(input.excerpt ?? ''),
      targetPage: String(input.targetPage ?? 'Rain的工作空间'),
      submittedAt: now,
      status: 'PENDING_MUSE',
    };
    this.notionInbox.unshift(item);
    this.eventBus.publish(
      createTeamEvent({
        ts: now,
        type: 'inbox.submitted',
        channel: 'notion_inbox',
        actor_id: input.authorId,
        member_id: input.authorId,
        project_id: item.projectId,
        source_ref: `notion_inbox:${item.id}`,
        summary: `已投递至 Notion 只读收件箱：${item.title}`,
        payload: { inbox_id: item.id, status: 'DONE' },
      }),
    );
    this.persist();
    this.notify();
    return item;
  }

  commitNotionInbox(itemId, actorId) {
    if (actorId !== 'muse') {
      const err = new Error('Notion 单点写入门禁：仅队长 Muse 可验收并写入 Notion 总库');
      err.statusCode = 403;
      throw err;
    }
    const item = this.notionInbox.find((i) => i.id === itemId);
    if (!item) {
      const err = new Error(`Inbox item not found: ${itemId}`);
      err.statusCode = 404;
      throw err;
    }
    const now = this.nowFn();
    item.status = 'COMMITTED';
    item.committedBy = 'muse';
    item.committedAt = now;
    this.eventBus.publish(
      createTeamEvent({
        ts: now,
        type: 'inbox.committed',
        channel: 'notion_inbox',
        actor_id: 'muse',
        member_id: 'muse',
        project_id: item.projectId ?? DEFAULT_PROJECT_ID,
        source_ref: `notion_inbox:${item.id}`,
        summary: `Muse 单点写入 Notion：${item.title}（署名归因：${item.authorId}）`,
        payload: { inbox_id: item.id, author_id: item.authorId, status: 'WORKING' },
      }),
    );
    this.persist();
    this.notify();
    return item;
  }

  promoteRoutine(routineId) {
    const routine = this.routines.find((r) => r.id === routineId);
    if (!routine) {
      const err = new Error(`Routine not found: ${routineId}`);
      err.statusCode = 404;
      throw err;
    }
    if (routine.manualRuns < 3) {
      const err = new Error(
        `Routine 晋升门禁拦截：需手动跑通至少 3 次（当前 ${routine.manualRuns} 次）`,
      );
      err.statusCode = 400;
      throw err;
    }
    const now = this.nowFn();
    routine.promoted = true;
    this.eventBus.publish(
      createTeamEvent({
        ts: now,
        type: 'routine.promoted',
        channel: 'captain_sync',
        actor_id: 'muse',
        member_id: 'muse',
        project_id: DEFAULT_PROJECT_ID,
        source_ref: `routine:${routine.id}`,
        summary: `Routine 晋升固化：${routine.name} (${routine.version})`,
        payload: { routine_id: routine.id, version: routine.version, status: 'WORKING' },
      }),
    );
    this.persist();
    this.notify();
    return routine;
  }

  getSnapshot(atTime) {
    const now = atTime ?? this.nowFn();
    this.evaluateStaleEscalations(now);

    const allEvents = this.eventBus.getAll();
    const eventsByMember = new Map();
    for (const evt of allEvents) {
      if (!evt.member_id) continue;
      let list = eventsByMember.get(evt.member_id);
      if (!list) {
        list = [];
        eventsByMember.set(evt.member_id, list);
      }
      list.push(evt);
    }

    const members = TEAM_ROSTER.map((profile) =>
      projectMemberState(profile, eventsByMember.get(profile.id) ?? [], now),
    );

    const pendingApprovals = this.approvals.filter((a) => a.status === 'PENDING');
    const latestDelivery =
      this.tasks.find((t) => t.status === 'DELIVERED')?.title ?? '暂无交付';

    const staleBreakdown = {
      FRESH: members.filter((m) => m.freshnessTier === 'FRESH').length,
      STALE_L1: members.filter((m) => m.freshnessTier === 'STALE_L1').length,
      STALE_L2: members.filter((m) => m.freshnessTier === 'STALE_L2').length,
      OFFLINE: members.filter((m) => m.freshnessTier === 'OFFLINE').length,
    };

    const widget = {
      updatedAt: now,
      pendingApprovals: pendingApprovals.length,
      activeMembers: members.filter((m) => m.status === 'WORKING').length,
      staleMembers: members.filter((m) => m.isStale).length,
      staleAlertMembers: staleBreakdown.STALE_L2 + staleBreakdown.OFFLINE,
      latestDelivery,
      topAlert: pendingApprovals[0]?.title ?? null,
    };

    return {
      serverTime: now,
      staleThresholdSec: STALE_THRESHOLDS_MS.L1_SOFT / 1000,
      staleThresholdsSec: {
        L1_SOFT: STALE_THRESHOLDS_MS.L1_SOFT / 1000,
        L2_HARD: STALE_THRESHOLDS_MS.L2_HARD / 1000,
        OFFLINE: STALE_THRESHOLDS_MS.OFFLINE / 1000,
      },
      staleBreakdown,
      eventBusMeta: this.eventBus.getMeta(),
      members,
      approvals: [...this.approvals],
      tasks: [...this.tasks],
      handoffs: [...this.handoffs],
      digest: this.digest.slice(0, MAX_DIGEST_ITEMS),
      routines: [...this.routines],
      notionInbox: [...this.notionInbox],
      recentEvents: this.eventBus.query({ limit: 50 }),
      widget,
    };
  }
}
