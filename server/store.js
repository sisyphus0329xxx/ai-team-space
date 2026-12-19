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
import {
  DEFAULT_TOKEN_LIMIT,
  evaluateBudgetState,
} from '../shared/budgetGuard.js';
import {
  buildDailyRetrospective,
  computeProjectSummaries,
  filterSnapshotByProject,
} from '../shared/retrospective.js';
import { EventBus } from './eventBus.js';
import { createInitialSeed } from './seed.js';

export const STALE_THRESHOLD_MS = STALE_THRESHOLDS_MS.L1_SOFT;
export const MAX_DIGEST_ITEMS = 3;

export class TeamSpaceStore {
  constructor(options = {}) {
    this.persistPath = options.persistPath;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.baseTokenLimit = options.baseTokenLimit ?? DEFAULT_TOKEN_LIMIT;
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
   * Canonical v1.0 event ingestion endpoint with FSM transition guard and 100% Token Budget Circuit Breaker.
   */
  publishEvent(rawEvent) {
    if (
      rawEvent &&
      (rawEvent.type === 'task.dispatched' ||
        (rawEvent.type === 'agent.status_changed' && rawEvent.payload?.status === 'WORKING')) &&
      !rawEvent.payload?.budget_override
    ) {
      const budget = this.getBudgetState();
      if (budget.circuitOpen) {
        const err = new Error(
          `Token 预算已达 100% 硬熔断（${budget.tokensUsed}/${budget.tokenLimit}），已拦截新增工作派活；请先人工提额放行`,
        );
        err.statusCode = 429;
        err.code = 'BUDGET_CIRCUIT_OPEN';
        throw err;
      }
    }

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

  getBudgetState() {
    return evaluateBudgetState(this.eventBus.getAll(), {
      baseTokenLimit: this.baseTokenLimit,
    });
  }

  recordTokenUsage(input) {
    const memberId = String(input.memberId ?? 'muse');
    if (!VALID_MEMBER_IDS.has(memberId)) {
      const err = new Error(`Invalid memberId: ${memberId}`);
      err.statusCode = 400;
      throw err;
    }
    const tokens = Number(input.tokens ?? 0);
    if (!Number.isFinite(tokens) || tokens <= 0) {
      const err = new Error('tokens must be a positive number');
      err.statusCode = 400;
      throw err;
    }

    const now = this.nowFn();
    const projectId = input.projectId ? String(input.projectId) : DEFAULT_PROJECT_ID;
    const before = this.getBudgetState();

    const usageEvent = createTeamEvent({
      ts: now,
      type: 'budget.usage_recorded',
      channel: 'budget_guard',
      actor_id: 'system',
      member_id: memberId,
      project_id: projectId,
      task_id: input.taskId ? String(input.taskId) : null,
      source_ref: `budget_guard:usage:${now}`,
      summary:
        String(input.summary ?? '').trim() ||
        `${memberId} 上报 Token 消耗 +${tokens.toLocaleString()}`,
      payload: {
        tokens,
        ...(typeof input.costUsd === 'number' ? { cost_usd: input.costUsd } : {}),
        model: input.model ? String(input.model) : 'standard',
      },
    });
    this.eventBus.publish(usageEvent, { silent: true });

    const after = this.getBudgetState();
    const triggeredCrossings = [];

    // Emit idempotent 80% warning once per limit cycle
    if (before.usageRatio < 0.8 && after.usageRatio >= 0.8) {
      const warnRes = this.eventBus.publish(
        createTeamEvent({
          event_id: `evt-budget-warn80-${after.tokenLimit}-${now}`,
          idempotency_key: `budget-cross:WARN_80:${after.tokenLimit}`,
          ts: now + 1,
          type: 'budget.threshold_crossed',
          channel: 'budget_guard',
          actor_id: 'system',
          member_id: null,
          project_id: projectId,
          source_ref: 'budget_guard:WARN_80',
          summary: `Token 预算越过 80% 预警线（${after.usagePct}%，${after.tokensUsed}/${after.tokenLimit}），建议轻量模型降档`,
          payload: {
            level: 'WARN_80',
            usage_pct: after.usagePct,
            tokens_used: after.tokensUsed,
            token_limit: after.tokenLimit,
          },
        }),
        { silent: true },
      );
      if (!warnRes.deduplicated) triggeredCrossings.push(warnRes.event);
    }

    // Emit idempotent 100% hard circuit trip and pause active WORKING agents
    if (before.usageRatio < 1.0 && after.usageRatio >= 1.0) {
      const tripRes = this.eventBus.publish(
        createTeamEvent({
          event_id: `evt-budget-trip100-${after.tokenLimit}-${now}`,
          idempotency_key: `budget-cross:TRIP_100:${after.tokenLimit}`,
          ts: now + 2,
          type: 'budget.threshold_crossed',
          channel: 'budget_guard',
          actor_id: 'system',
          member_id: null,
          project_id: projectId,
          source_ref: 'budget_guard:TRIP_100',
          summary: `Token 预算达到 100% 硬熔断（${after.usagePct}%），已自动暂停所有活跃工位`,
          payload: {
            level: 'TRIP_100',
            usage_pct: after.usagePct,
            tokens_used: after.tokensUsed,
            token_limit: after.tokenLimit,
          },
        }),
        { silent: true },
      );
      if (!tripRes.deduplicated) triggeredCrossings.push(tripRes.event);

      // Pause every currently WORKING member into PAUSED_BUDGET
      for (const profile of TEAM_ROSTER) {
        const proj = this.getMemberProjection(profile.id, now + 2);
        if (proj && proj.businessStatus === 'WORKING') {
          this.eventBus.publish(
            createTeamEvent({
              ts: now + 3,
              type: 'agent.status_changed',
              channel: 'budget_guard',
              actor_id: 'system',
              member_id: profile.id,
              project_id: proj.currentProjectId,
              task_id: proj.currentTaskId,
              source_ref: 'budget_guard:auto_pause',
              summary: 'Token 预算 100% 熔断：已自动暂停执行并停止动画',
              payload: { status: 'PAUSED_BUDGET', reason: 'TRIP_100' },
            }),
            { silent: true },
          );
        }
      }
    }

    this.persist();
    this.notify();
    return {
      usageEvent,
      triggeredCrossings,
      budget: this.getBudgetState(),
    };
  }

  grantBudgetOverride(input) {
    const extraTokens = Number(input.extraTokens ?? 0);
    const reason = String(input.reason ?? '').trim();
    if (!Number.isFinite(extraTokens) || extraTokens <= 0) {
      const err = new Error('extraTokens must be a positive number');
      err.statusCode = 400;
      throw err;
    }
    if (!reason) {
      const err = new Error('人工解除熔断必须填写原因 reason');
      err.statusCode = 400;
      throw err;
    }

    const now = this.nowFn();
    const overrideEvt = createTeamEvent({
      ts: now,
      type: 'budget.override_granted',
      channel: 'budget_guard',
      actor_id: 'user',
      member_id: null,
      project_id: DEFAULT_PROJECT_ID,
      source_ref: `budget_guard:override:${now}`,
      summary: `用户人工提额 +${extraTokens.toLocaleString()} tokens 并解除熔断：${reason}`,
      payload: {
        extra_tokens: extraTokens,
        reason,
      },
    });
    this.eventBus.publish(overrideEvt, { silent: true });

    const updatedBudget = this.getBudgetState();
    // If circuit is now closed, resume PAUSED_BUDGET members if requested (default true)
    if (!updatedBudget.circuitOpen && input.resumePaused !== false) {
      for (const profile of TEAM_ROSTER) {
        const proj = this.getMemberProjection(profile.id, now + 1);
        if (proj && proj.businessStatus === 'PAUSED_BUDGET') {
          this.eventBus.publish(
            createTeamEvent({
              ts: now + 1,
              type: 'agent.status_changed',
              channel: 'budget_guard',
              actor_id: 'user',
              member_id: profile.id,
              project_id: proj.currentProjectId,
              task_id: proj.currentTaskId,
              source_ref: 'budget_guard:override_resume',
              summary: `预算已人工提额放行，恢复执行（${reason}）`,
              payload: { status: 'WORKING', budget_override: true },
            }),
            { silent: true },
          );
        }
      }
    }

    this.persist();
    this.notify();
    return {
      overrideEvent: overrideEvt,
      budget: this.getBudgetState(),
    };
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

  queryTasks(filters = {}) {
    const projectId =
      filters.projectId && filters.projectId !== 'ALL' ? String(filters.projectId) : null;
    const ownerId =
      filters.ownerId && filters.ownerId !== 'ALL' ? String(filters.ownerId) : null;
    const status =
      filters.status && filters.status !== 'ALL' ? String(filters.status).toUpperCase() : null;
    const search = filters.search ? String(filters.search).trim().toLowerCase() : '';
    const rawLimit = Number(filters.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;

    let items = [...this.tasks];
    if (projectId) {
      items = items.filter((t) => (t.projectId ?? DEFAULT_PROJECT_ID) === projectId);
    }
    if (ownerId) {
      items = items.filter((t) => t.ownerId === ownerId);
    }
    if (status) {
      if (status === 'OPEN') {
        items = items.filter((t) => t.status !== 'DELIVERED');
      } else {
        items = items.filter((t) => String(t.status ?? '').toUpperCase() === status);
      }
    }
    if (search) {
      items = items.filter((t) =>
        [t.id, t.title, t.summary, t.evidence]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(search)),
      );
    }

    items.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));

    const summaryByStatus = {};
    for (const task of items) {
      const key = String(task.status ?? 'UNKNOWN');
      summaryByStatus[key] = (summaryByStatus[key] ?? 0) + 1;
    }

    const sliced = items.slice(0, limit);
    return {
      total: items.length,
      count: sliced.length,
      summaryByStatus,
      tasks: sliced,
    };
  }

  queryApprovals(filters = {}) {
    let items = [...this.approvals];
    if (filters.status && filters.status !== 'ALL') {
      if (filters.status === 'HISTORY') {
        items = items.filter((a) => a.status !== 'PENDING');
      } else {
        items = items.filter((a) => a.status === filters.status);
      }
    }
    if (filters.category && filters.category !== 'ALL') {
      items = items.filter((a) => a.category === filters.category);
    }
    if (filters.requesterId) {
      items = items.filter((a) => a.requesterId === filters.requesterId);
    }
    if (filters.projectId && filters.projectId !== 'ALL') {
      items = items.filter((a) => (a.projectId ?? DEFAULT_PROJECT_ID) === filters.projectId);
    }
    return items.sort((a, b) => b.createdAt - a.createdAt);
  }

  createApproval(input) {
    const validCategories = new Set(['MONEY', 'PUBLISH', 'DELETE', 'AUTH', 'FREE_PII']);
    const category = String(input.category ?? '').toUpperCase();
    if (!validCategories.has(category)) {
      const err = new Error(`Invalid hard-gate approval category: ${category}`);
      err.statusCode = 400;
      throw err;
    }
    const requesterId = String(input.requesterId ?? '');
    if (!VALID_MEMBER_IDS.has(requesterId)) {
      const err = new Error(`Invalid requesterId: ${requesterId}`);
      err.statusCode = 400;
      throw err;
    }
    const now = this.nowFn();
    const id = input.id || `apr-${now}-${Math.random().toString(36).slice(2, 6)}`;
    const projectId = input.projectId ?? DEFAULT_PROJECT_ID;
    const item = {
      id,
      title: String(input.title ?? '').trim() || '未命名硬闸门审批',
      category,
      riskLevel: category === 'MONEY' || category === 'DELETE' ? 'CRITICAL' : 'HIGH',
      requesterId,
      projectId,
      taskId: input.taskId ? String(input.taskId) : `T-${now}`,
      summary: String(input.summary ?? '').trim() || '触发硬闸门审批条件，需用户拍板',
      irreversibleImpact: String(input.irreversibleImpact ?? '对外或资金操作不可撤回'),
      rollbackPoint: String(input.rollbackPoint ?? '操作前保持冻结'),
      evidenceRef: String(input.evidenceRef ?? '待核验'),
      status: 'PENDING',
      createdAt: now,
    };
    this.approvals.unshift(item);

    this.eventBus.publish(
      createTeamEvent({
        event_id: `evt-apr-req-${id}`,
        idempotency_key: `approval-request:${id}`,
        ts: now,
        type: 'approval.requested',
        channel: 'approval_gate',
        actor_id: requesterId,
        member_id: requesterId,
        project_id: projectId,
        task_id: item.taskId,
        source_ref: `approval_gate:${id}`,
        summary: `触发 ${category} 硬闸门审批：${item.title}`,
        payload: {
          approval_id: id,
          category,
          status: 'WAITING_APPROVAL',
        },
      }),
    );

    this.persist();
    this.notify();
    return item;
  }

  resolveApproval(approvalId, decision, note = '') {
    const validDecisions = new Set(['APPROVED', 'REJECTED', 'CHANGES_REQUESTED']);
    if (!validDecisions.has(decision)) {
      const err = new Error(`Invalid approval decision: ${decision}`);
      err.statusCode = 400;
      throw err;
    }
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
    if (decision === 'CHANGES_REQUESTED' && !String(note).trim()) {
      const err = new Error('打回修改（CHANGES_REQUESTED）必须填写修改意见 note');
      err.statusCode = 400;
      throw err;
    }
    const now = this.nowFn();
    item.status = decision;
    item.resolvedAt = now;
    item.resolvedBy = 'user';
    item.resolutionNote = String(note ?? '').trim();

    const task = this.tasks.find((t) => t.id === item.taskId);
    if (task) {
      task.status = decision === 'APPROVED' ? 'IN_PROGRESS' : 'WAITING_APPROVAL';
      task.updatedAt = now;
    }

    const nextAgentStatus =
      decision === 'APPROVED'
        ? 'WORKING'
        : decision === 'CHANGES_REQUESTED'
          ? 'NEEDS_YOU'
          : 'IDLE';
    const decisionText =
      decision === 'APPROVED'
        ? '已批准放行'
        : decision === 'CHANGES_REQUESTED'
          ? '已打回修改'
          : '已拒绝拦截';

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
        summary: `审批${decisionText}：${item.title}${item.resolutionNote ? `（${item.resolutionNote}）` : ''}`,
        payload: {
          approval_id: approvalId,
          decision,
          note: item.resolutionNote,
          status: nextAgentStatus,
        },
      }),
    );

    this.persist();
    this.notify();
    return item;
  }

  batchResolveApprovals(ids, decision, note = '') {
    if (!Array.isArray(ids) || ids.length === 0) {
      const err = new Error('ids must be a non-empty array');
      err.statusCode = 400;
      throw err;
    }
    const results = [];
    for (const id of ids) {
      try {
        const approval = this.resolveApproval(id, decision, note);
        results.push({ id, ok: true, status: approval.status });
      } catch (err) {
        results.push({ id, ok: false, error: err.message, statusCode: err.statusCode ?? 400 });
      }
    }
    return results;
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
    const now =
      typeof atTime === 'number'
        ? atTime
        : typeof atTime === 'object' && atTime !== null && typeof atTime.atTime === 'number'
          ? atTime.atTime
          : this.nowFn();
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

    const budget = this.getBudgetState();

    const widget = {
      updatedAt: now,
      pendingApprovals: pendingApprovals.length,
      activeMembers: members.filter((m) => m.status === 'WORKING').length,
      staleMembers: members.filter((m) => m.isStale).length,
      staleAlertMembers: staleBreakdown.STALE_L2 + staleBreakdown.OFFLINE,
      budgetPct: budget.usagePct,
      budgetState: budget.breakerState,
      latestDelivery,
      topAlert: budget.circuitOpen
        ? 'Token 预算已达 100% 熔断'
        : pendingApprovals[0]?.title ?? null,
    };

    const snapshot = {
      serverTime: now,
      staleThresholdSec: STALE_THRESHOLDS_MS.L1_SOFT / 1000,
      staleThresholdsSec: {
        L1_SOFT: STALE_THRESHOLDS_MS.L1_SOFT / 1000,
        L2_HARD: STALE_THRESHOLDS_MS.L2_HARD / 1000,
        OFFLINE: STALE_THRESHOLDS_MS.OFFLINE / 1000,
      },
      staleBreakdown,
      budget,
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

    const projectId = typeof atTime === 'object' && atTime !== null ? atTime.projectId : undefined;
    return filterSnapshotByProject(snapshot, projectId);
  }

  getProjects() {
    return computeProjectSummaries(this.getSnapshot());
  }

  getDailyRetrospective(options = {}) {
    const snap = this.getSnapshot();
    return buildDailyRetrospective(snap, this.eventBus.getAll(), {
      now: options.now ?? this.nowFn(),
      projectId: options.projectId,
    });
  }
}
