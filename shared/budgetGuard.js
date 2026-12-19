import { DEFAULT_PROJECT_ID } from './eventSchema.js';

export const BUDGET_THRESHOLDS = Object.freeze({
  WARN_RATIO: 0.8,
  CUTOFF_RATIO: 1.0,
});

export const DEFAULT_TOKEN_LIMIT = 1_000_000;

/**
 * Pure deterministic Token Budget & 80/100 Circuit Breaker evaluator.
 * Derives usage, cost, member/project attribution, and circuit state strictly from EventBus log.
 */
export function evaluateBudgetState(events, options = {}) {
  const baseLimit = options.baseTokenLimit ?? DEFAULT_TOKEN_LIMIT;
  let tokenLimit = baseLimit;
  let tokensUsed = 0;
  let costUsd = 0;
  const byMember = {};
  const byProject = {};
  const overrides = [];
  const crossings = [];

  const ordered = [...events].sort((a, b) => a.ts - b.ts);

  for (const evt of ordered) {
    if (evt.type === 'budget.usage_recorded') {
      const tokens = Number(evt.payload?.tokens ?? 0);
      const cost =
        typeof evt.payload?.cost_usd === 'number'
          ? evt.payload.cost_usd
          : Number(((tokens / 1_000_000) * 2.5).toFixed(4));
      tokensUsed += tokens;
      costUsd += cost;

      const memberId = evt.member_id ?? evt.actor_id ?? 'muse';
      if (!byMember[memberId]) byMember[memberId] = { tokens: 0, costUsd: 0, sharePct: 0 };
      byMember[memberId].tokens += tokens;
      byMember[memberId].costUsd = Number((byMember[memberId].costUsd + cost).toFixed(4));

      const projectId = evt.project_id ?? DEFAULT_PROJECT_ID;
      if (!byProject[projectId]) byProject[projectId] = { tokens: 0, costUsd: 0 };
      byProject[projectId].tokens += tokens;
      byProject[projectId].costUsd = Number((byProject[projectId].costUsd + cost).toFixed(4));
    } else if (evt.type === 'budget.override_granted') {
      const extra = Number(evt.payload?.extra_tokens ?? 0);
      if (extra > 0) {
        tokenLimit += extra;
      }
      overrides.push({
        eventId: evt.event_id,
        extraTokens: extra,
        reason: evt.payload?.reason ?? evt.summary,
        grantedAt: evt.ts,
        grantedBy: evt.actor_id,
      });
    } else if (evt.type === 'budget.threshold_crossed') {
      crossings.push({
        eventId: evt.event_id,
        level: evt.payload?.level,
        usagePct: evt.payload?.usage_pct,
        ts: evt.ts,
      });
    }
  }

  for (const memberStats of Object.values(byMember)) {
    memberStats.sharePct =
      tokensUsed > 0 ? Number(((memberStats.tokens / tokensUsed) * 100).toFixed(1)) : 0;
  }

  const usageRatio = tokenLimit > 0 ? tokensUsed / tokenLimit : 0;
  const usagePct = Number((usageRatio * 100).toFixed(1));

  let breakerState = 'NORMAL';
  let advisory = '预算正常：按任务复杂度动态选型。';
  if (usageRatio >= BUDGET_THRESHOLDS.CUTOFF_RATIO) {
    breakerState = 'TRIPPED_100';
    advisory = '已触发 100% 硬熔断：已暂停活跃派活并拦截新增工作事件，需用户人工提额放行。';
  } else if (usageRatio >= BUDGET_THRESHOLDS.WARN_RATIO) {
    breakerState = 'WARNING_80';
    advisory = '已越过 80% 预警线：建议日常清洗/路由降档至轻量模型低推理，避免触顶熔断。';
  }

  return {
    baseTokenLimit: baseLimit,
    tokenLimit,
    tokensUsed,
    remainingTokens: Math.max(0, tokenLimit - tokensUsed),
    costUsd: Number(costUsd.toFixed(4)),
    usageRatio: Number(usageRatio.toFixed(4)),
    usagePct,
    warnThresholdPct: BUDGET_THRESHOLDS.WARN_RATIO * 100,
    cutoffThresholdPct: BUDGET_THRESHOLDS.CUTOFF_RATIO * 100,
    breakerState,
    circuitOpen: breakerState === 'TRIPPED_100',
    advisory,
    byMember,
    byProject,
    overrides,
    crossings,
  };
}
