import { DEFAULT_PROJECT_ID } from './eventSchema.js';

/**
 * Project registry adhering strictly to 团队协议.md naming separation:
 * Rain (personal brand) / Sisyphus AI (AI product) / AI Team Space (internal workspace).
 */
export const TEAM_PROJECTS = Object.freeze([
  {
    id: 'proj-ai-team-space',
    name: 'AI 团队空间',
    color: '#38bdf8',
    description: '等距像素办公室、统一事件总线、硬闸门审批与五模块工程演进',
  },
  {
    id: 'proj-sisyphus-ai',
    name: 'Sisyphus AI 项目',
    color: '#818cf8',
    description: 'Sisyphus AI 产品研发、竞品红队核查与知识库检索',
  },
  {
    id: 'proj-brand-rain',
    name: 'Rain 个人品牌',
    color: '#facc15',
    description: 'Rain 个人品牌内容、视觉初稿与脱敏终稿润色',
  },
]);

export const PROJECT_MAP = Object.fromEntries(TEAM_PROJECTS.map((p) => [p.id, p]));

export function computeProjectSummaries(snapshot) {
  return TEAM_PROJECTS.map((proj) => {
    const members = (snapshot.members ?? []).filter((m) => m.currentProjectId === proj.id);
    const pendingApprovals = (snapshot.approvals ?? []).filter(
      (a) => (a.projectId ?? DEFAULT_PROJECT_ID) === proj.id && a.status === 'PENDING',
    ).length;
    const inProgressTasks = (snapshot.tasks ?? []).filter(
      (t) => (t.projectId ?? DEFAULT_PROJECT_ID) === proj.id && t.status !== 'DELIVERED',
    ).length;
    const deliveredTasks = (snapshot.tasks ?? []).filter(
      (t) => (t.projectId ?? DEFAULT_PROJECT_ID) === proj.id && t.status === 'DELIVERED',
    ).length;
    const budgetProj = snapshot.budget?.byProject?.[proj.id] ?? { tokens: 0, costUsd: 0 };

    return {
      ...proj,
      memberCount: members.length,
      activeMembers: members.filter((m) => m.status === 'WORKING').length,
      pendingApprovals,
      inProgressTasks,
      deliveredTasks,
      tokensUsed: budgetProj.tokens,
      costUsd: budgetProj.costUsd,
    };
  });
}

export function filterSnapshotByProject(snapshot, projectId) {
  if (!projectId || projectId === 'ALL') {
    return {
      ...snapshot,
      activeProjectId: 'ALL',
      projects: computeProjectSummaries(snapshot),
    };
  }

  const matches = (item) => (item.projectId ?? item.project_id ?? DEFAULT_PROJECT_ID) === projectId;

  const filteredApprovals = (snapshot.approvals ?? []).filter(matches);
  const filteredTasks = (snapshot.tasks ?? []).filter(matches);
  const filteredHandoffs = (snapshot.handoffs ?? []).filter(matches);
  const filteredInbox = (snapshot.notionInbox ?? []).filter(matches);
  const filteredEvents = (snapshot.recentEvents ?? []).filter(matches);
  const members = (snapshot.members ?? []).map((m) => ({
    ...m,
    matchesProject: m.currentProjectId === projectId,
  }));

  return {
    ...snapshot,
    activeProjectId: projectId,
    projects: computeProjectSummaries(snapshot),
    members,
    approvals: filteredApprovals,
    tasks: filteredTasks,
    handoffs: filteredHandoffs,
    notionInbox: filteredInbox,
    recentEvents: filteredEvents,
  };
}

/**
 * Pure Today's Retrospective generator driven strictly by real EventBus logs and workspace state.
 */
export function buildDailyRetrospective(snapshot, allEvents, options = {}) {
  const now = options.now ?? snapshot.serverTime ?? Date.now();
  const projectId = options.projectId && options.projectId !== 'ALL' ? options.projectId : 'ALL';
  const projectName = projectId === 'ALL' ? '全部项目' : (PROJECT_MAP[projectId]?.name ?? projectId);

  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayStartMs = dayStart.getTime();
  const dateStr = dayStart.toISOString().slice(0, 10);

  const scopeFilter = (pid) =>
    projectId === 'ALL' || (pid ?? DEFAULT_PROJECT_ID) === projectId;

  const todayEvents = (allEvents ?? []).filter(
    (e) => e.ts >= dayStartMs && e.ts <= now && scopeFilter(e.project_id),
  );

  const scopedTasks = (snapshot.tasks ?? []).filter((t) => scopeFilter(t.projectId));
  const scopedApprovals = (snapshot.approvals ?? []).filter((a) => scopeFilter(a.projectId));
  const scopedMembers = (snapshot.members ?? []).filter(
    (m) => projectId === 'ALL' || m.currentProjectId === projectId,
  );

  const deliveries = scopedTasks.filter((t) => t.status === 'DELIVERED');
  const inProgress = scopedTasks.filter((t) => t.status !== 'DELIVERED');
  const pendingApprovals = scopedApprovals.filter((a) => a.status === 'PENDING');
  const resolvedApprovals = scopedApprovals.filter((a) => a.status !== 'PENDING');

  const staleEscalations = todayEvents.filter((e) => e.type === 'agent.stale_escalated');
  const budgetCrossings = todayEvents.filter((e) => e.type === 'budget.threshold_crossed');
  const usageEvents = todayEvents.filter((e) => e.type === 'budget.usage_recorded');

  const tokensUsed = usageEvents.reduce((sum, e) => sum + Number(e.payload?.tokens ?? 0), 0);
  const costUsd = Number(
    usageEvents
      .reduce(
        (sum, e) =>
          sum +
          (typeof e.payload?.cost_usd === 'number'
            ? e.payload.cost_usd
            : (Number(e.payload?.tokens ?? 0) / 1_000_000) * 2.5),
        0,
      )
      .toFixed(4),
  );

  const bottlenecks = [];
  for (const m of scopedMembers) {
    if (m.freshnessTier === 'STALE_L2' || m.freshnessTier === 'OFFLINE') {
      bottlenecks.push(
        `${m.profile.name} 处于 ${m.freshnessLabel}（业务态 ${m.businessStatus}，静默 ${m.staleAgeSec}s）`,
      );
    }
    if (m.businessStatus === 'PAUSED_BUDGET') {
      bottlenecks.push(`${m.profile.name} 因 Token 预算 100% 熔断暂停`);
    }
    if (m.approvalOverdue) {
      bottlenecks.push(`${m.profile.name} 等待审批超时（>${m.staleAgeSec}s）`);
    }
  }
  for (const b of budgetCrossings) {
    bottlenecks.push(`预算阈值事件：${b.summary}`);
  }

  const carryOver = [
    ...pendingApprovals.map((a) => `[待拍板/${a.category}] ${a.title}（发起：${a.requesterId}）`),
    ...inProgress.map((t) => `[进行中/${t.id}] ${t.title}（负责人：${t.ownerId}）`),
  ];

  const avgTurnaroundSec =
    resolvedApprovals.length > 0
      ? Math.round(
          resolvedApprovals.reduce(
            (acc, a) => acc + Math.max(0, (a.resolvedAt ?? now) - a.createdAt),
            0,
          ) /
            resolvedApprovals.length /
            1000,
        )
      : null;

  const mdLines = [
    `# 今日复盘 · ${dateStr}（${projectName}）`,
    '',
    `> 数据来源：AI 团队空间统一事件总线（Schema v1.0，实时聚合，无虚构进度）`,
    '',
    '## 1. 核心指标',
    `- 今日真实事件：${todayEvents.length} 条`,
    `- 已交付任务：${deliveries.length} 项 ｜ 进行中：${inProgress.length} 项`,
    `- 硬闸门审批：已处置 ${resolvedApprovals.length} 项 / 待拍板 ${pendingApprovals.length} 项${avgTurnaroundSec !== null ? `（平均响应 ${avgTurnaroundSec}s）` : ''}`,
    `- Token 消耗：${tokensUsed.toLocaleString()} tokens（预估 $${costUsd.toFixed(4)}）`,
    `- 异常升级：STALE-L2 失联 ${staleEscalations.length} 次 ｜ 预算阈值触发 ${budgetCrossings.length} 次`,
    '',
    '## 2. 今日交付清单',
    ...(deliveries.length
      ? deliveries.map((d) => `- **${d.title}**（${d.ownerId}）— 凭证：\`${d.evidence}\``)
      : ['- 今日暂无已交付项']),
    '',
    '## 3. 审批拍板记录',
    ...(resolvedApprovals.length
      ? resolvedApprovals.map(
          (a) =>
            `- [${a.status}] **${a.title}**（${a.category} / 发起：${a.requesterId}）${a.resolutionNote ? ` — 意见：${a.resolutionNote}` : ''}`,
        )
      : ['- 今日暂无已处置审批']),
    '',
    '## 4. 阻塞与风险点',
    ...(bottlenecks.length ? bottlenecks.map((b) => `- ${b}`) : ['- 当前无高优阻塞与失联风险']),
    '',
    '## 5. 明日 / 下一棒待推进（Carry-Over）',
    ...(carryOver.length ? carryOver.map((c) => `- [ ] ${c}`) : ['- 无遗留待办']),
    '',
    '---',
    '_注：按团队协议，本复盘草稿交由队长 Muse 核验后单点写入 Notion「Rain的工作空间」。_',
  ];

  return {
    dateStr,
    generatedAt: now,
    projectId,
    projectName,
    totals: {
      eventsCount: todayEvents.length,
      deliveriesCount: deliveries.length,
      inProgressCount: inProgress.length,
      approvalsResolved: resolvedApprovals.length,
      approvalsPending: pendingApprovals.length,
      avgApprovalTurnaroundSec: avgTurnaroundSec,
      staleEscalations: staleEscalations.length,
      budgetCrossings: budgetCrossings.length,
      tokensUsed,
      costUsd,
    },
    deliveries,
    decisions: resolvedApprovals,
    bottlenecks,
    carryOver,
    markdown: mdLines.join('\n'),
  };
}
