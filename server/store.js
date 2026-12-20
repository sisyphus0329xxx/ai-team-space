import fs from 'node:fs';
import path from 'node:path';
import { TEAM_ROSTER, VALID_MEMBER_IDS } from '../shared/roster.js';
import {
  createTeamEvent,
  DEFAULT_PROJECT_ID,
  normalizeLegacyActivity,
  validateTeamEvent,
} from '../shared/eventSchema.js';
import {
  APPROVAL_EXPIRY_MS,
  matchesApprovalCategory,
  normalizeApprovalCategory,
  OWNER_ONLY_CATEGORIES,
} from '../shared/approvals.js';
import {
  enrichTask,
  normalizeTaskState,
  TASK_STATES,
} from '../shared/taskStates.js';
import {
  assertValidTransition,
  projectMemberState,
  STALE_THRESHOLDS_MS,
  STUCK_THRESHOLD_MS,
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
import {
  COMPACTION_KEEP_EVENTS,
  EventLog,
  resolveDataPaths,
  SNAPSHOT_INTERVAL,
} from './eventLog.js';
import { EventBus } from './eventBus.js';
import { createInitialSeed } from './seed.js';

export {
  OWNER_ONLY_CATEGORIES,
  APPROVAL_EXPIRY_MS,
  TASK_STATES,
  SNAPSHOT_INTERVAL,
  COMPACTION_KEEP_EVENTS,
  STUCK_THRESHOLD_MS,
};
export const STALE_THRESHOLD_MS = STALE_THRESHOLDS_MS.L1_SOFT;
export const MAX_DIGEST_ITEMS = 3;

export class TeamSpaceStore {
  constructor(options = {}) {
    const resolved = resolveDataPaths(options.dataDir ?? options.persistPath);
    this.dataDir = resolved.dataDir;
    this.persistPath = options.persistPath ?? resolved.persistPath;
    this.eventLogPath = options.eventLogPath ?? resolved.eventLogPath;
    this.snapshotPath = options.snapshotPath ?? resolved.snapshotPath;
    this.snapshotInterval = options.snapshotInterval ?? SNAPSHOT_INTERVAL;
    this.compactionKeep = options.compactionKeep ?? COMPACTION_KEEP_EVENTS;
    this.approvalExpiryMs = options.approvalExpiryMs ?? APPROVAL_EXPIRY_MS;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.baseTokenLimit = options.baseTokenLimit ?? DEFAULT_TOKEN_LIMIT;
    this.listeners = new Set();

    this.eventLog = new EventLog({
      eventLogPath: this.eventLogPath,
      snapshotPath: this.snapshotPath,
      snapshotInterval: this.snapshotInterval,
      compactionKeep: this.compactionKeep,
    });
    this.compactedMemberTail = new Map();
    this.compactedBudgetEvents = [];
    this.approvalIdempotencyIndex = new Map();

    this.eventBus = this._createEventBus([], {});
    this.approvals = [];
    this.tasks = [];
    this.handoffs = [];
    this.digest = [];
    this.routines = [];
    this.notionInbox = [];
    this.loadOrSeed();
  }

  _createEventBus(initialEvents = [], busOptions = {}) {
    return new EventBus(initialEvents, {
      eventLog: this.eventLog,
      snapshotInterval: this.snapshotInterval,
      compactionKeep: this.compactionKeep,
      onCompact: (dropped) => this._foldCompactedEvents(dropped),
      onSnapshot: (seq) => this._writeEventSnapshot(seq),
      ...busOptions,
    });
  }

  _rebuildApprovalIdempotencyIndex() {
    this.approvalIdempotencyIndex.clear();
    for (const item of this.approvals) {
      if (item && typeof item.idempotencyKey === 'string' && item.idempotencyKey.trim()) {
        this.approvalIdempotencyIndex.set(item.idempotencyKey.trim(), item.id);
      }
    }
  }

  _enrichSeedApproval(item) {
    if (!item || typeof item !== 'object') return item;
    const norm = normalizeApprovalCategory(item.category);
    const createdAt = typeof item.createdAt === 'number' ? item.createdAt : this.nowFn();
    return {
      ...item,
      ...(norm.ok ? { ownerOnlyCategory: norm.ownerOnlyCategory, ownerOnly: true } : {}),
      expiresAt: typeof item.expiresAt === 'number' ? item.expiresAt : createdAt + this.approvalExpiryMs,
    };
  }

  _foldCompactedEvents(droppedEvents) {
    if (!Array.isArray(droppedEvents) || droppedEvents.length === 0) return;

    // Preserve latest liveness event and latest business-status event per member
    for (const evt of droppedEvents) {
      if (evt.member_id) {
        const existing = this.compactedMemberTail.get(evt.member_id) ?? [];
        const combined = [...existing, evt].sort((a, b) => (a.ts - b.ts) || ((a.seq ?? 0) - (b.seq ?? 0)));
        const livenessEvents = combined.filter((e) => e.type !== 'agent.stale_escalated');
        const lastLiveness = livenessEvents[livenessEvents.length - 1] ?? null;
        const businessEvents = combined.filter(
          (e) => e.type !== 'agent.heartbeat' && e.type !== 'agent.stale_escalated' && e.payload && typeof e.payload.status === 'string',
        );
        const lastBusiness = businessEvents[businessEvents.length - 1] ?? null;

        const nextTail = [];
        if (lastBusiness) nextTail.push(lastBusiness);
        if (lastLiveness && lastLiveness.event_id !== lastBusiness?.event_id) {
          nextTail.push(lastLiveness);
        }
        nextTail.sort((a, b) => (a.ts - b.ts) || ((a.seq ?? 0) - (b.seq ?? 0)));
        this.compactedMemberTail.set(evt.member_id, nextTail);
      }
    }

    // Fold compacted budget usage and override events into O(1) synthetic aggregates
    const usageBuckets = new Map();
    let totalOverride = 0;
    let overrideTs = 0;
    for (const evt of [...this.compactedBudgetEvents, ...droppedEvents]) {
      if (evt.type === 'budget.usage_recorded') {
        const memberId = evt.member_id ?? 'muse';
        const projectId = evt.project_id ?? DEFAULT_PROJECT_ID;
        const key = `${memberId}::${projectId}`;
        const prev = usageBuckets.get(key) ?? {
          memberId,
          projectId,
          tokens: 0,
          costUsd: 0,
          ts: evt.ts,
        };
        const tokens = Number(evt.payload?.tokens ?? 0);
        const cost =
          typeof evt.payload?.cost_usd === 'number'
            ? evt.payload.cost_usd
            : (tokens / 1_000_000) * 2.5;
        prev.tokens += tokens;
        prev.costUsd += cost;
        prev.ts = Math.max(prev.ts, evt.ts);
        usageBuckets.set(key, prev);
      } else if (evt.type === 'budget.override_granted') {
        totalOverride += Number(evt.payload?.extra_tokens ?? 0);
        overrideTs = Math.max(overrideTs, evt.ts);
      }
    }

    const foldedBudget = [];
    for (const [key, bucket] of usageBuckets.entries()) {
      if (bucket.tokens <= 0) continue;
      foldedBudget.push(
        createTeamEvent({
          event_id: `evt-compacted-usage-${key}`,
          idempotency_key: `compacted-usage:${key}`,
          ts: bucket.ts,
          type: 'budget.usage_recorded',
          channel: 'budget_guard',
          actor_id: 'system',
          member_id: bucket.memberId,
          project_id: bucket.projectId,
          source_ref: 'compaction:usage',
          summary: `Compacted token usage baseline (${bucket.tokens})`,
          payload: {
            tokens: bucket.tokens,
            cost_usd: Number(bucket.costUsd.toFixed(4)),
            compacted: true,
          },
        }),
      );
    }
    if (totalOverride > 0) {
      foldedBudget.push(
        createTeamEvent({
          event_id: 'evt-compacted-override',
          idempotency_key: 'compacted-override',
          ts: overrideTs || this.nowFn(),
          type: 'budget.override_granted',
          channel: 'budget_guard',
          actor_id: 'user',
          member_id: null,
          project_id: DEFAULT_PROJECT_ID,
          source_ref: 'compaction:override',
          summary: `Compacted budget override baseline (+${totalOverride})`,
          payload: {
            extra_tokens: totalOverride,
            reason: 'compacted_baseline',
            compacted: true,
          },
        }),
      );
    }
    this.compactedBudgetEvents = foldedBudget;
  }

  _writeEventSnapshot(seq) {
    if (!this.snapshotPath) return;
    this.eventLog.writeSnapshotSync({
      snapshotSeq: seq,
      savedAt: this.nowFn(),
      lastSeq: this.eventBus.lastSeq,
      compactedThroughSeq: this.eventBus.compactedThroughSeq,
      approvals: this.approvals,
      tasks: this.tasks,
      handoffs: this.handoffs,
      digest: this.digest,
      routines: this.routines,
      notionInbox: this.notionInbox,
      compactedMemberTail: Object.fromEntries(this.compactedMemberTail.entries()),
      compactedBudgetEvents: this.compactedBudgetEvents,
    });
  }

  loadOrSeed() {
    const hasEventLog = Boolean(this.eventLogPath && fs.existsSync(this.eventLogPath));
    const hasSnapshot = Boolean(this.snapshotPath && fs.existsSync(this.snapshotPath));
    const hasLegacyState = Boolean(this.persistPath && fs.existsSync(this.persistPath));

    if (hasEventLog || hasSnapshot) {
      try {
        const snapData = hasSnapshot ? this.eventLog.readSnapshotSync() : null;
        let legacyState = null;
        if (hasLegacyState) {
          try {
            legacyState = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8'));
          } catch {
            legacyState = null;
          }
        }
        const base = snapData ?? legacyState ?? {};
        const logEvents = hasEventLog ? this.eventLog.readAllSync() : [];
        const normalizedEvents = logEvents.map((e) =>
          e.schema_version === '1.0' ? e : normalizeLegacyActivity(e, this.nowFn()),
        );

        this.approvals = (base.approvals ?? []).map((a) => this._enrichSeedApproval(a));
        this.tasks = base.tasks ?? [];
        this.handoffs = base.handoffs ?? [];
        this.digest = (base.digest ?? []).slice(0, MAX_DIGEST_ITEMS);
        this.routines = base.routines ?? [];
        this.notionInbox = base.notionInbox ?? [];
        this.compactedMemberTail = new Map(Object.entries(base.compactedMemberTail ?? {}));
        this.compactedBudgetEvents = Array.isArray(base.compactedBudgetEvents)
          ? base.compactedBudgetEvents
          : [];
        this._rebuildApprovalIdempotencyIndex();

        this.eventBus = this._createEventBus(normalizedEvents, {
          hydrateOnly: true,
          initialLastSeq: Math.max(
            Number(base.lastSeq ?? 0),
            Number(base.snapshotSeq ?? 0),
            Number(legacyState?.lastSeq ?? 0),
          ),
          initialCompactedThroughSeq: Number(
            base.compactedThroughSeq ?? legacyState?.compactedThroughSeq ?? 0,
          ),
          initialLastSnapshotSeq: Number(base.snapshotSeq ?? 0),
        });
        return;
      } catch {
        // Fallback to legacy state / seed on unreadable files
      }
    }

    if (hasLegacyState) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8'));
        const normalizedEvents = (parsed.events ?? []).map((e) =>
          e.schema_version === '1.0' ? e : normalizeLegacyActivity(e, this.nowFn()),
        );
        this.approvals = (parsed.approvals ?? []).map((a) => this._enrichSeedApproval(a));
        this.tasks = parsed.tasks ?? [];
        this.handoffs = parsed.handoffs ?? [];
        this.digest = (parsed.digest ?? []).slice(0, MAX_DIGEST_ITEMS);
        this.routines = parsed.routines ?? [];
        this.notionInbox = parsed.notionInbox ?? [];
        this.compactedMemberTail = new Map(Object.entries(parsed.compactedMemberTail ?? {}));
        this.compactedBudgetEvents = Array.isArray(parsed.compactedBudgetEvents)
          ? parsed.compactedBudgetEvents
          : [];
        this._rebuildApprovalIdempotencyIndex();
        this.eventBus = this._createEventBus(normalizedEvents, {
          hydrateOnly: true,
          initialLastSeq: Number(parsed.lastSeq ?? 0),
          initialCompactedThroughSeq: Number(parsed.compactedThroughSeq ?? 0),
        });
        return;
      } catch {
        // Fallback to seed on unreadable state
      }
    }

    const seed = createInitialSeed(this.nowFn());
    this.approvals = seed.approvals.map((a) => this._enrichSeedApproval(a));
    this.tasks = seed.tasks;
    this.handoffs = seed.handoffs;
    this.digest = seed.digest.slice(0, MAX_DIGEST_ITEMS);
    this.routines = seed.routines;
    this.notionInbox = seed.notionInbox;
    this.compactedMemberTail = new Map();
    this.compactedBudgetEvents = [];
    this._rebuildApprovalIdempotencyIndex();
    this.eventBus = this._createEventBus(seed.events);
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
          lastSeq: this.eventBus.lastSeq,
          compactedThroughSeq: this.eventBus.compactedThroughSeq,
          events: this.eventBus.getAll(),
          approvals: this.approvals,
          tasks: this.tasks,
          handoffs: this.handoffs,
          digest: this.digest,
          routines: this.routines,
          notionInbox: this.notionInbox,
          compactedMemberTail: Object.fromEntries(this.compactedMemberTail.entries()),
          compactedBudgetEvents: this.compactedBudgetEvents,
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
   * Canonical v1.0 event ingestion endpoint with idempotency fast-path,
   * FSM transition guard, and 100% Token Budget Circuit Breaker.
   */
  publishEvent(rawEvent) {
    const validation = validateTeamEvent(rawEvent);
    if (!validation.ok) {
      const err = new Error(`Invalid TeamEvent schema: ${validation.errors.join('; ')}`);
      err.statusCode = 400;
      err.details = validation.errors;
      throw err;
    }

    // Check idempotency BEFORE budget/FSM guards so retrying an accepted event always returns original result
    const duplicate = this.eventBus.findDuplicate(validation.event);
    if (duplicate) {
      return this.eventBus.publish(validation.event);
    }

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
    const result = this.eventBus.publish(validation.event);
    if (!result.deduplicated) {
      this.persist();
      this.notify();
    }
    return result;
  }

  getBudgetState() {
    return evaluateBudgetState([...this.compactedBudgetEvents, ...this.eventBus.getAll()], {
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
    const tail = this.compactedMemberTail.get(memberId) ?? [];
    const memberEvents = this.eventBus.getAll().filter((e) => e.member_id === memberId);
    return projectMemberState(profile, [...tail, ...memberEvents], now);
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

  replayEventsSince(sinceSeq, filters = {}) {
    const result = this.eventBus.replaySince(sinceSeq, filters);
    if (result.resyncRequired) {
      return {
        ...result,
        resync: true,
        reason: 'EVENT_LOG_COMPACTED',
        meta: this.eventBus.getMeta(),
        snapshot: this.getSnapshot(),
      };
    }
    return {
      ...result,
      resync: false,
      meta: this.eventBus.getMeta(),
    };
  }

  queryTasks(filters = {}) {
    const projectId =
      filters.projectId && filters.projectId !== 'ALL' ? String(filters.projectId) : null;
    const ownerId =
      filters.ownerId && filters.ownerId !== 'ALL' ? String(filters.ownerId) : null;
    const rawStatus =
      filters.status && filters.status !== 'ALL' ? String(filters.status).trim() : null;
    const statusUpper = rawStatus ? rawStatus.toUpperCase() : null;
    const rawState =
      filters.state && filters.state !== 'ALL' ? String(filters.state).trim() : null;
    const stateFilter = rawState ? normalizeTaskState(rawState) : null;
    const search = filters.search ? String(filters.search).trim().toLowerCase() : '';
    const rawLimit = Number(filters.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;

    let items = this.tasks.map((t) => enrichTask(t));
    if (projectId) {
      items = items.filter((t) => (t.projectId ?? DEFAULT_PROJECT_ID) === projectId);
    }
    if (ownerId) {
      items = items.filter((t) => t.ownerId === ownerId);
    }
    if (stateFilter) {
      items = items.filter((t) => t.state === stateFilter);
    }
    if (statusUpper) {
      if (statusUpper === 'OPEN') {
        items = items.filter((t) => t.state !== 'done' && t.state !== 'failed');
      } else {
        const mappedState = normalizeTaskState(statusUpper);
        items = items.filter(
          (t) =>
            String(t.status ?? '').toUpperCase() === statusUpper ||
            (mappedState !== null && t.state === mappedState),
        );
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
    const summaryByState = {
      queued: 0,
      running: 0,
      needs_owner: 0,
      done: 0,
      failed: 0,
    };
    for (const task of items) {
      const key = String(task.status ?? 'UNKNOWN');
      summaryByStatus[key] = (summaryByStatus[key] ?? 0) + 1;
      if (task.state in summaryByState) {
        summaryByState[task.state] += 1;
      }
    }

    const sliced = items.slice(0, limit);
    return {
      total: items.length,
      count: sliced.length,
      summaryByStatus,
      summaryByState,
      tasks: sliced,
    };
  }

  queryApprovals(filters = {}) {
    this.expirePendingApprovals(this.nowFn());
    let items = [...this.approvals];
    if (filters.status && filters.status !== 'ALL') {
      if (filters.status === 'HISTORY') {
        items = items.filter((a) => a.status !== 'PENDING');
      } else {
        items = items.filter((a) => a.status === filters.status);
      }
    }
    if (filters.category && filters.category !== 'ALL') {
      items = items.filter((a) => matchesApprovalCategory(a, filters.category));
    }
    if (filters.requesterId) {
      items = items.filter((a) => a.requesterId === filters.requesterId);
    }
    if (filters.projectId && filters.projectId !== 'ALL') {
      items = items.filter((a) => (a.projectId ?? DEFAULT_PROJECT_ID) === filters.projectId);
    }
    return items.sort((a, b) => b.createdAt - a.createdAt);
  }

  expirePendingApprovals(atTime) {
    const now = atTime ?? this.nowFn();
    const expired = [];

    for (const item of this.approvals) {
      if (item.status !== 'PENDING') continue;
      const createdAt = typeof item.createdAt === 'number' ? item.createdAt : now;
      const expiresAt =
        typeof item.expiresAt === 'number' ? item.expiresAt : createdAt + this.approvalExpiryMs;
      if (now < expiresAt) continue;

      item.status = 'REJECTED';
      item.expired = true;
      item.expiredAt = now;
      item.resolvedAt = now;
      item.resolvedBy = 'system';
      item.resolutionReason = 'EXPIRED_24H';
      item.resolutionNote = '审批超过 24 小时未响应，已自动过期并拒绝（绝不自动批准）';

      const task = this.tasks.find((t) => t.id === item.taskId);
      if (task) {
        task.status = 'FAILED';
        task.state = 'failed';
        task.updatedAt = now;
      }

      this.eventBus.publish(
        createTeamEvent({
          event_id: `evt-apr-exp-${item.id}`,
          idempotency_key: `approval-expired:${item.id}`,
          ts: now,
          type: 'approval.expired',
          channel: 'approval_gate',
          actor_id: 'system',
          member_id: item.requesterId,
          project_id: item.projectId ?? DEFAULT_PROJECT_ID,
          task_id: item.taskId,
          source_ref: `approval_gate:${item.id}`,
          summary: `审批超时 24h 自动过期拒绝（绝不自动批准）：${item.title}`,
          payload: {
            approval_id: item.id,
            category: item.category,
            owner_only_category: item.ownerOnlyCategory ?? null,
            decision: 'REJECTED',
            reason: 'EXPIRED_24H',
            auto_approved: false,
            expired_at: now,
            created_at: createdAt,
            status: 'IDLE',
          },
        }),
        { silent: true },
      );

      expired.push(item);
    }

    if (expired.length > 0) {
      this.persist();
    }
    return expired;
  }

  createApprovalWithMeta(input) {
    const rawIdem = input.idempotency_key ?? input.idempotencyKey;
    const idempotencyKey = typeof rawIdem === 'string' ? rawIdem.trim() : '';
    if (idempotencyKey) {
      const existingId = this.approvalIdempotencyIndex.get(idempotencyKey);
      if (existingId) {
        const existing = this.approvals.find((a) => a.id === existingId);
        if (existing) {
          return { approval: existing, deduplicated: true };
        }
      }
    }

    const catInfo = normalizeApprovalCategory(input.category);
    if (!catInfo.ok) {
      const err = new Error(catInfo.error);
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
      category: catInfo.category,
      ownerOnlyCategory: catInfo.ownerOnlyCategory,
      ownerOnly: true,
      riskLevel: catInfo.riskLevel,
      requesterId,
      projectId,
      taskId: input.taskId ? String(input.taskId) : `T-${now}`,
      summary: String(input.summary ?? '').trim() || '触发硬闸门审批条件，需用户拍板',
      irreversibleImpact: String(input.irreversibleImpact ?? '对外或资金操作不可撤回'),
      rollbackPoint: String(input.rollbackPoint ?? '操作前保持冻结'),
      evidenceRef: String(input.evidenceRef ?? '待核验'),
      status: 'PENDING',
      createdAt: now,
      expiresAt: now + this.approvalExpiryMs,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
    this.approvals.unshift(item);
    if (idempotencyKey) {
      this.approvalIdempotencyIndex.set(idempotencyKey, id);
    }

    this.eventBus.publish(
      createTeamEvent({
        event_id: `evt-apr-req-${id}`,
        idempotency_key: idempotencyKey ? `approval-request:${idempotencyKey}` : `approval-request:${id}`,
        ts: now,
        type: 'approval.requested',
        channel: 'approval_gate',
        actor_id: requesterId,
        member_id: requesterId,
        project_id: projectId,
        task_id: item.taskId,
        source_ref: `approval_gate:${id}`,
        summary: `触发 ${catInfo.category} 硬闸门审批：${item.title}`,
        payload: {
          approval_id: id,
          category: catInfo.category,
          owner_only_category: catInfo.ownerOnlyCategory,
          owner_only: true,
          expires_at: item.expiresAt,
          status: 'WAITING_APPROVAL',
        },
      }),
    );

    this.persist();
    this.notify();
    return { approval: item, deduplicated: false };
  }

  createApproval(input) {
    return this.createApprovalWithMeta(input).approval;
  }

  resolveApproval(approvalId, decision, note = '') {
    this.expirePendingApprovals(this.nowFn());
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
      task.status =
        decision === 'APPROVED'
          ? 'IN_PROGRESS'
          : decision === 'REJECTED'
            ? 'FAILED'
            : 'WAITING_APPROVAL';
      task.state = normalizeTaskState(task.status);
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
    this.expirePendingApprovals(now);
    this.evaluateStaleEscalations(now);

    const allEvents = this.eventBus.getAll();
    const eventsByMember = new Map();
    for (const [memberId, tailEvents] of this.compactedMemberTail.entries()) {
      if (tailEvents.length > 0) {
        eventsByMember.set(memberId, [...tailEvents]);
      }
    }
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
      stuckMembers: members.filter((m) => m.stuck).length,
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
      stuckThresholdSec: STUCK_THRESHOLD_MS / 1000,
      staleThresholdsSec: {
        L1_SOFT: STALE_THRESHOLDS_MS.L1_SOFT / 1000,
        L2_HARD: STALE_THRESHOLDS_MS.L2_HARD / 1000,
        OFFLINE: STALE_THRESHOLDS_MS.OFFLINE / 1000,
      },
      staleBreakdown,
      ownerOnlyCategories: [...OWNER_ONLY_CATEGORIES],
      taskStates: [...TASK_STATES],
      budget,
      eventBusMeta: this.eventBus.getMeta(),
      members,
      approvals: [...this.approvals],
      tasks: this.tasks.map((t) => enrichTask(t)),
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
