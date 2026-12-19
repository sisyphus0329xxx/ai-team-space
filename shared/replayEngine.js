import { TEAM_ROSTER } from './roster.js';
import { createTeamEvent, DEFAULT_PROJECT_ID } from './eventSchema.js';
import { projectMemberState, STALE_THRESHOLDS_MS } from './stateMachine.js';
import { DEFAULT_TOKEN_LIMIT, evaluateBudgetState } from './budgetGuard.js';
import { computeProjectSummaries } from './retrospective.js';

export const DRILL_SCENARIOS = Object.freeze([
  {
    id: 'drill-approval-chain',
    name: '演练1：审批硬闸门全链路',
    description: '派活 → 成员直交 → PUBLISH 硬闸门拦截 → 抽屉拍板放行 → 交付完成',
    focus: 'P0 事件总线 + 集中审批抽屉 + 色光切换',
  },
  {
    id: 'drill-stale-recovery',
    name: '演练2：分层 STALE 失联与恢复',
    description: '实时工作 → >60s STALE-L1 停动画熄灯 → >5m STALE-L2 失联红警 → 纯心跳恢复 FRESH',
    focus: 'P0 分层 STALE + P1 工位速读色光',
  },
  {
    id: 'drill-budget-breaker',
    name: '演练3：Token 80/100 熔断与放行',
    description: '45% 正常 → 85% 预警线 → 105% 硬熔断自动暂停工位 → 人工提额 +400k 解除恢复',
    focus: 'P1 Token 预算熔断 + 状态机守卫 + 色光红警',
  },
]);

/**
 * Generate a deterministic, strictly isolated timeline of canonical TeamEvent v1.0 frames
 * for a given drill scenario. Never mutates live workspace store.
 */
export function buildDrillScenario(scenarioId, baseTs = 1_766_160_000_000) {
  const meta = DRILL_SCENARIOS.find((s) => s.id === scenarioId);
  if (!meta) {
    const err = new Error(`Unknown drill scenario: ${scenarioId}`);
    err.statusCode = 404;
    throw err;
  }

  const frames = [];

  if (scenarioId === 'drill-approval-chain') {
    frames.push(
      {
        label: '1. Muse 派活深研',
        evalAt: baseTs + 5_000,
        events: [
          createTeamEvent({
            event_id: 'drill-apr-1',
            idempotency_key: 'drill-apr-1',
            ts: baseTs + 2_000,
            type: 'agent.status_changed',
            channel: 'replay',
            actor_id: 'muse',
            member_id: 'muse',
            project_id: DEFAULT_PROJECT_ID,
            task_id: 'T-DRILL-01',
            summary: '演练：Muse 启动任务拆解并派发 Gemini Pro',
            payload: { status: 'WORKING' },
          }),
          createTeamEvent({
            event_id: 'drill-apr-2',
            idempotency_key: 'drill-apr-2',
            ts: baseTs + 4_000,
            type: 'agent.status_changed',
            channel: 'replay',
            actor_id: 'muse',
            member_id: 'gemini',
            project_id: DEFAULT_PROJECT_ID,
            task_id: 'T-DRILL-01',
            summary: '演练：Gemini Pro 正在执行多源架构评审',
            payload: { status: 'WORKING' },
          }),
        ],
      },
      {
        label: '2. 成员直交 Antigravity',
        evalAt: baseTs + 15_000,
        events: [
          createTeamEvent({
            event_id: 'drill-apr-3',
            idempotency_key: 'drill-apr-3',
            ts: baseTs + 12_000,
            type: 'handoff.created',
            channel: 'replay',
            actor_id: 'gemini',
            member_id: 'antigravity',
            project_id: DEFAULT_PROJECT_ID,
            task_id: 'T-DRILL-01',
            summary: '演练：标准 8 字段交接包已直交 Antigravity 进入工程实现',
            payload: { status: 'WORKING', from: 'gemini', to: 'antigravity' },
          }),
        ],
      },
      {
        label: '3. 触发 PUBLISH 硬闸门',
        evalAt: baseTs + 25_000,
        events: [
          createTeamEvent({
            event_id: 'drill-apr-4',
            idempotency_key: 'drill-apr-4',
            ts: baseTs + 22_000,
            type: 'approval.requested',
            channel: 'replay',
            actor_id: 'gemini',
            member_id: 'gemini',
            project_id: DEFAULT_PROJECT_ID,
            task_id: 'T-DRILL-01',
            summary: '演练：触发 PUBLISH 硬闸门，工位切换琥珀色光等待用户拍板',
            payload: {
              approval_id: 'drill-apr-item-1',
              category: 'PUBLISH',
              title: '演练发布：团队空间 v2 上线',
              status: 'WAITING_APPROVAL',
            },
          }),
        ],
      },
      {
        label: '4. 抽屉拍板放行',
        evalAt: baseTs + 35_000,
        events: [
          createTeamEvent({
            event_id: 'drill-apr-5',
            idempotency_key: 'drill-apr-5',
            ts: baseTs + 32_000,
            type: 'approval.resolved',
            channel: 'replay',
            actor_id: 'user',
            member_id: 'gemini',
            project_id: DEFAULT_PROJECT_ID,
            task_id: 'T-DRILL-01',
            summary: '演练：用户于集中审批抽屉批准放行，Gemini 恢复执行',
            payload: {
              approval_id: 'drill-apr-item-1',
              decision: 'APPROVED',
              note: '演练核验通过',
              status: 'WORKING',
            },
          }),
        ],
      },
      {
        label: '5. 工程交付完成',
        evalAt: baseTs + 45_000,
        events: [
          createTeamEvent({
            event_id: 'drill-apr-6',
            idempotency_key: 'drill-apr-6',
            ts: baseTs + 42_000,
            type: 'task.completed',
            channel: 'replay',
            actor_id: 'antigravity',
            member_id: 'antigravity',
            project_id: DEFAULT_PROJECT_ID,
            task_id: 'T-DRILL-01',
            summary: '演练：测试全过，Antigravity 标记 DONE（青绿交付光环）',
            payload: { status: 'DONE' },
          }),
        ],
      },
    );
  } else if (scenarioId === 'drill-stale-recovery') {
    frames.push(
      {
        label: '1. ChatGPT 实时检索 (FRESH)',
        evalAt: baseTs + 10_000,
        events: [
          createTeamEvent({
            event_id: 'drill-stale-1',
            idempotency_key: 'drill-stale-1',
            ts: baseTs + 5_000,
            type: 'agent.status_changed',
            channel: 'replay',
            actor_id: 'muse',
            member_id: 'chatgpt',
            project_id: 'proj-sisyphus-ai',
            task_id: 'T-DRILL-STALE',
            summary: '演练：ChatGPT Free 正在只读检索 Notion 档案（FRESH 实时翠绿）',
            payload: { status: 'WORKING' },
          }),
        ],
      },
      {
        label: '2. 静默 75s -> STALE-L1 停动画',
        evalAt: baseTs + 80_000,
        events: [],
      },
      {
        label: '3. 静默 320s -> STALE-L2 失联红警',
        evalAt: baseTs + 325_000,
        events: [
          createTeamEvent({
            event_id: 'drill-stale-2',
            idempotency_key: 'drill-stale-2',
            ts: baseTs + 325_000,
            type: 'agent.stale_escalated',
            channel: 'replay',
            actor_id: 'system',
            member_id: 'chatgpt',
            project_id: 'proj-sisyphus-ai',
            task_id: 'T-DRILL-STALE',
            summary: '演练：超过 5 分钟无心跳，升级 STALE-L2 绯红告警（禁止假动画）',
            payload: { freshness_tier: 'STALE_L2', business_status: 'WORKING' },
          }),
        ],
      },
      {
        label: '4. 收到纯心跳 -> 恢复 FRESH WORKING',
        evalAt: baseTs + 345_000,
        events: [
          createTeamEvent({
            event_id: 'drill-stale-3',
            idempotency_key: 'drill-stale-3',
            ts: baseTs + 340_000,
            type: 'agent.heartbeat',
            channel: 'replay',
            actor_id: 'muse',
            member_id: 'chatgpt',
            project_id: 'proj-sisyphus-ai',
            task_id: 'T-DRILL-STALE',
            summary: '演练：收到 agent.heartbeat，恢复 FRESH 且保留原 WORKING 业务态',
            payload: { recovered_from: 'STALE_L2' },
          }),
        ],
      },
    );
  } else if (scenarioId === 'drill-budget-breaker') {
    frames.push(
      {
        label: '1. 预算正常 45% (NORMAL)',
        evalAt: baseTs + 10_000,
        events: [
          createTeamEvent({
            event_id: 'drill-bud-1',
            idempotency_key: 'drill-bud-1',
            ts: baseTs + 2_000,
            type: 'agent.status_changed',
            channel: 'replay',
            actor_id: 'muse',
            member_id: 'muse',
            summary: '演练：Muse 调度运行中',
            payload: { status: 'WORKING' },
          }),
          createTeamEvent({
            event_id: 'drill-bud-2',
            idempotency_key: 'drill-bud-2',
            ts: baseTs + 4_000,
            type: 'agent.status_changed',
            channel: 'replay',
            actor_id: 'muse',
            member_id: 'antigravity',
            summary: '演练：Antigravity 编码运行中',
            payload: { status: 'WORKING' },
          }),
          createTeamEvent({
            event_id: 'drill-bud-3',
            idempotency_key: 'drill-bud-3',
            ts: baseTs + 6_000,
            type: 'budget.usage_recorded',
            channel: 'replay',
            actor_id: 'system',
            member_id: 'gemini',
            summary: '演练：当前累计消耗 450,000 / 1,000,000 tokens (45%)',
            payload: { tokens: 450_000, cost_usd: 1.125 },
          }),
        ],
      },
      {
        label: '2. 越过 80% 预警线 (85%)',
        evalAt: baseTs + 20_000,
        events: [
          createTeamEvent({
            event_id: 'drill-bud-4',
            idempotency_key: 'drill-bud-4',
            ts: baseTs + 15_000,
            type: 'budget.usage_recorded',
            channel: 'replay',
            actor_id: 'system',
            member_id: 'gemini',
            summary: '演练：深研批次消耗 +400,000 tokens（累计 85%）',
            payload: { tokens: 400_000, cost_usd: 1.0 },
          }),
          createTeamEvent({
            event_id: 'drill-bud-5',
            idempotency_key: 'drill-bud-5',
            ts: baseTs + 16_000,
            type: 'budget.threshold_crossed',
            channel: 'replay',
            actor_id: 'system',
            member_id: null,
            summary: '演练：触发 WARN_80 预警，建议降档轻量模型',
            payload: { level: 'WARN_80', usage_pct: 85 },
          }),
        ],
      },
      {
        label: '3. 触顶 100% 硬熔断 (105%)',
        evalAt: baseTs + 30_000,
        events: [
          createTeamEvent({
            event_id: 'drill-bud-6',
            idempotency_key: 'drill-bud-6',
            ts: baseTs + 25_000,
            type: 'budget.usage_recorded',
            channel: 'replay',
            actor_id: 'system',
            member_id: 'antigravity',
            summary: '演练：构建批次消耗 +200,000 tokens（累计 105% 触发硬熔断）',
            payload: { tokens: 200_000, cost_usd: 0.5 },
          }),
          createTeamEvent({
            event_id: 'drill-bud-7',
            idempotency_key: 'drill-bud-7',
            ts: baseTs + 26_000,
            type: 'budget.threshold_crossed',
            channel: 'replay',
            actor_id: 'system',
            member_id: null,
            summary: '演练：触发 TRIP_100 硬熔断，自动暂停所有活跃工位',
            payload: { level: 'TRIP_100', usage_pct: 105 },
          }),
          createTeamEvent({
            event_id: 'drill-bud-8',
            idempotency_key: 'drill-bud-8',
            ts: baseTs + 27_000,
            type: 'agent.status_changed',
            channel: 'replay',
            actor_id: 'system',
            member_id: 'muse',
            summary: '演练：预算 100% 熔断自动暂停 Muse',
            payload: { status: 'PAUSED_BUDGET' },
          }),
          createTeamEvent({
            event_id: 'drill-bud-9',
            idempotency_key: 'drill-bud-9',
            ts: baseTs + 27_500,
            type: 'agent.status_changed',
            channel: 'replay',
            actor_id: 'system',
            member_id: 'antigravity',
            summary: '演练：预算 100% 熔断自动暂停 Antigravity',
            payload: { status: 'PAUSED_BUDGET' },
          }),
        ],
      },
      {
        label: '4. 人工提额 +400k 解除熔断',
        evalAt: baseTs + 42_000,
        events: [
          createTeamEvent({
            event_id: 'drill-bud-10',
            idempotency_key: 'drill-bud-10',
            ts: baseTs + 38_000,
            type: 'budget.override_granted',
            channel: 'replay',
            actor_id: 'user',
            member_id: null,
            summary: '演练：用户人工提额 +400,000 tokens（占比降至 75% NORMAL）',
            payload: { extra_tokens: 400_000, reason: '演练放行' },
          }),
          createTeamEvent({
            event_id: 'drill-bud-11',
            idempotency_key: 'drill-bud-11',
            ts: baseTs + 39_000,
            type: 'agent.status_changed',
            channel: 'replay',
            actor_id: 'user',
            member_id: 'muse',
            summary: '演练：解除熔断恢复 Muse 工作',
            payload: { status: 'WORKING', budget_override: true },
          }),
          createTeamEvent({
            event_id: 'drill-bud-12',
            idempotency_key: 'drill-bud-12',
            ts: baseTs + 39_500,
            type: 'agent.status_changed',
            channel: 'replay',
            actor_id: 'user',
            member_id: 'antigravity',
            summary: '演练：解除熔断恢复 Antigravity 工作',
            payload: { status: 'WORKING', budget_override: true },
          }),
        ],
      },
    );
  }

  return {
    scenario: meta,
    isolated: true,
    frames,
  };
}

/**
 * Convert a flat chronological EventBus log into replayable frames (1 event per frame).
 */
export function buildLiveReplayFrames(events) {
  const ordered = [...events].sort((a, b) => a.ts - b.ts);
  return ordered.map((evt, idx) => ({
    label: `#${idx + 1} ${evt.type}`,
    evalAt: evt.ts,
    events: [evt],
  }));
}

/**
 * Pure deterministic snapshot reconstructor at frame `frameIndex` (0..frames.length-1).
 * Rebuilds member states (via tiered STALE FSM), approvals, budget 80/100, and project summaries.
 */
export function reconstructSnapshotAtFrame(frames, frameIndex, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return null;
  }
  const safeIndex = Math.max(0, Math.min(frameIndex, frames.length - 1));
  const cumulativeEvents = [];
  for (let i = 0; i <= safeIndex; i += 1) {
    cumulativeEvents.push(...(frames[i].events ?? []));
  }

  const currentFrame = frames[safeIndex];
  const simulatedNow = currentFrame.evalAt ?? cumulativeEvents[cumulativeEvents.length - 1]?.ts ?? Date.now();

  const eventsByMember = new Map();
  const approvalsMap = new Map();

  for (const evt of cumulativeEvents) {
    if (evt.member_id) {
      let list = eventsByMember.get(evt.member_id);
      if (!list) {
        list = [];
        eventsByMember.set(evt.member_id, list);
      }
      list.push(evt);
    }

    if (evt.type === 'approval.requested' && evt.payload?.approval_id) {
      approvalsMap.set(evt.payload.approval_id, {
        id: evt.payload.approval_id,
        title: evt.payload.title ?? evt.summary,
        category: evt.payload.category ?? 'PUBLISH',
        requesterId: evt.member_id ?? evt.actor_id,
        projectId: evt.project_id ?? DEFAULT_PROJECT_ID,
        taskId: evt.task_id ?? 'T-REPLAY',
        summary: evt.summary,
        irreversibleImpact: '演练回放只读快照',
        rollbackPoint: '退出回放立即恢复实时状态',
        evidenceRef: evt.source_ref,
        status: 'PENDING',
        createdAt: evt.ts,
      });
    } else if (evt.type === 'approval.resolved' && evt.payload?.approval_id) {
      const existing = approvalsMap.get(evt.payload.approval_id) ?? {
        id: evt.payload.approval_id,
        title: evt.summary,
        category: 'PUBLISH',
        requesterId: evt.member_id ?? 'muse',
        projectId: evt.project_id ?? DEFAULT_PROJECT_ID,
        taskId: evt.task_id ?? 'T-REPLAY',
        summary: evt.summary,
        irreversibleImpact: '演练回放只读快照',
        rollbackPoint: 'N/A',
        evidenceRef: evt.source_ref,
        createdAt: evt.ts,
      };
      existing.status = evt.payload.decision ?? 'APPROVED';
      existing.resolvedAt = evt.ts;
      existing.resolvedBy = evt.actor_id;
      existing.resolutionNote = evt.payload.note ?? '';
      approvalsMap.set(existing.id, existing);
    }
  }

  const members = TEAM_ROSTER.map((profile) =>
    projectMemberState(profile, eventsByMember.get(profile.id) ?? [], simulatedNow),
  );
  const budget = evaluateBudgetState(cumulativeEvents, {
    baseTokenLimit: options.baseTokenLimit ?? DEFAULT_TOKEN_LIMIT,
  });
  const approvals = [...approvalsMap.values()];
  const pendingApprovals = approvals.filter((a) => a.status === 'PENDING');

  const baseSnap = {
    isReplay: true,
    replayFrameIndex: safeIndex,
    replayTotalFrames: frames.length,
    replayLabel: currentFrame.label,
    serverTime: simulatedNow,
    staleThresholdSec: STALE_THRESHOLDS_MS.L1_SOFT / 1000,
    staleBreakdown: {
      FRESH: members.filter((m) => m.freshnessTier === 'FRESH').length,
      STALE_L1: members.filter((m) => m.freshnessTier === 'STALE_L1').length,
      STALE_L2: members.filter((m) => m.freshnessTier === 'STALE_L2').length,
      OFFLINE: members.filter((m) => m.freshnessTier === 'OFFLINE').length,
    },
    budget,
    eventBusMeta: {
      schemaVersion: '1.0',
      totalEvents: cumulativeEvents.length,
      deduplicatedCount: 0,
    },
    members,
    approvals,
    tasks: options.baseTasks ?? [],
    handoffs: options.baseHandoffs ?? [],
    digest: options.baseDigest ?? [],
    routines: options.baseRoutines ?? [],
    notionInbox: options.baseNotionInbox ?? [],
    recentEvents: [...cumulativeEvents].reverse().slice(0, 30),
    widget: {
      updatedAt: simulatedNow,
      pendingApprovals: pendingApprovals.length,
      activeMembers: members.filter((m) => m.status === 'WORKING').length,
      staleMembers: members.filter((m) => m.isStale).length,
      budgetPct: budget.usagePct,
      budgetState: budget.breakerState,
      latestDelivery: '回放模式',
      topAlert: currentFrame.label,
    },
  };

  return {
    ...baseSnap,
    projects: computeProjectSummaries(baseSnap),
  };
}
