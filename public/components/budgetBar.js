import { escapeHtml } from './office.js';

export function renderBudgetBar(budget, expanded) {
  if (!budget) return '';
  const pctClamped = Math.min(100, Math.max(0, budget.usagePct));
  const stateClass =
    budget.breakerState === 'TRIPPED_100'
      ? 'budget-tripped'
      : budget.breakerState === 'WARNING_80'
        ? 'budget-warn'
        : 'budget-normal';

  const stateBadge =
    budget.breakerState === 'TRIPPED_100'
      ? '⛔ 100% 硬熔断'
      : budget.breakerState === 'WARNING_80'
        ? '⚠ 80% 预警降档'
        : '● 预算正常';

  const memberRows = Object.entries(budget.byMember ?? {})
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .map(
      ([memberId, stats]) => `
      <span class="budget-member-pill">
        <strong>${escapeHtml(memberId)}</strong>
        ${(stats.tokens / 1000).toFixed(0)}k (${stats.sharePct}%)
      </span>
    `,
    )
    .join('');

  return `
    <section class="budget-bar ${stateClass}" aria-label="Token 预算熔断 80/100 监控条">
      <div class="budget-bar-top">
        <div class="budget-headline">
          <span class="budget-pill">${stateBadge}</span>
          <strong>Token 预算：${budget.tokensUsed.toLocaleString()} / ${budget.tokenLimit.toLocaleString()} (${budget.usagePct}%)</strong>
          <span class="mono-dim">预估 \$${budget.costUsd.toFixed(3)}</span>
        </div>
        <div class="btn-row">
          <button type="button" class="btn-xs" data-action="budget-simulate" data-tokens="150000">+150k 上报</button>
          ${
            budget.circuitOpen
              ? `<button type="button" class="btn-approve" data-action="budget-override">人工提额 +300k 解除熔断</button>`
              : ''
          }
          <button type="button" class="btn-xs" data-action="toggle-budget-detail">${expanded ? '收起明细' : '成员明细'}</button>
        </div>
      </div>

      <div class="budget-meter-wrap" role="progressbar" aria-valuenow="${budget.usagePct}" aria-valuemin="0" aria-valuemax="100">
        <div class="budget-meter-fill" style="width:${pctClamped}%"></div>
        <div class="budget-marker-80" title="80% 预警线"><span>80%</span></div>
        <div class="budget-marker-100" title="100% 硬熔断线"><span>100%</span></div>
      </div>

      <div class="budget-advisory">${escapeHtml(budget.advisory)}</div>

      ${
        expanded
          ? `<div class="budget-member-strip">${memberRows || '<span class="small-note">暂无成员用量事件</span>'}</div>`
          : ''
      }
    </section>
  `;
}
