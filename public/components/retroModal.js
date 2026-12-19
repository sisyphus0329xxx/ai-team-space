import { escapeHtml } from './office.js';

export function renderProjectFilterBar(projects, activeProjectId) {
  if (!Array.isArray(projects) || projects.length === 0) return '';
  const totalPending = projects.reduce((s, p) => s + p.pendingApprovals, 0);

  const pills = projects
    .map(
      (p) => `
      <button type="button"
        class="project-pill ${activeProjectId === p.id ? 'active' : ''}"
        data-action="select-project"
        data-project-id="${escapeHtml(p.id)}"
        style="--proj-color:${escapeHtml(p.color)}">
        <i class="proj-dot" style="background:${escapeHtml(p.color)}"></i>
        <span>${escapeHtml(p.name)}</span>
        <span class="proj-meta">${p.memberCount}人${p.pendingApprovals > 0 ? ` · ${p.pendingApprovals}待拍板` : ''}</span>
      </button>
    `,
    )
    .join('');

  return `
    <nav class="project-filter-bar" aria-label="项目筛选条">
      <div class="project-pills">
        <button type="button"
          class="project-pill ${activeProjectId === 'ALL' ? 'active' : ''}"
          data-action="select-project"
          data-project-id="ALL">
          <span>全部项目</span>
          <span class="proj-meta">${totalPending > 0 ? `${totalPending}待拍板` : '全景'}</span>
        </button>
        ${pills}
      </div>
      <button type="button" class="btn-primary" data-action="open-retro-modal">
        📋 今日复盘
      </button>
    </nav>
  `;
}

export function renderRetroModal(retroState) {
  if (!retroState.open) return '';
  const data = retroState.data;
  if (!data) {
    return `
      <div class="modal-backdrop" data-action="close-retro-modal">
        <div class="retro-modal" role="dialog" aria-modal="true" aria-label="今日复盘">
          <div class="loading-box">正在从真实事件总线聚合今日复盘…</div>
        </div>
      </div>
    `;
  }

  const { totals } = data;
  return `
    <div class="modal-backdrop" data-action="close-retro-modal" role="presentation">
      <section class="retro-modal" role="dialog" aria-modal="true" aria-label="今日复盘" data-stop-propagation="true">
        <header class="drawer-header">
          <div>
            <h3>今日复盘 · ${escapeHtml(data.dateStr)}（${escapeHtml(data.projectName)}）</h3>
            <span class="small-note">完全由当日真实 EventBus 日志聚合，零虚构进度；可复制交 Muse 单点写 Notion</span>
          </div>
          <button type="button" class="icon-btn" data-action="close-retro-modal" aria-label="关闭今日复盘">✕</button>
        </header>

        <div class="retro-kpi-grid">
          <div class="meta-box"><span class="meta-label">今日真实事件</span><strong>${totals.eventsCount}</strong></div>
          <div class="meta-box"><span class="meta-label">已交付 / 进行中</span><strong>${totals.deliveriesCount} / ${totals.inProgressCount}</strong></div>
          <div class="meta-box"><span class="meta-label">审批已处置 / 待拍板</span><strong>${totals.approvalsResolved} / ${totals.approvalsPending}</strong></div>
          <div class="meta-box"><span class="meta-label">Token / 预估费用</span><strong>${(totals.tokensUsed / 1000).toFixed(0)}k / \$${totals.costUsd.toFixed(3)}</strong></div>
          <div class="meta-box"><span class="meta-label">STALE告警 / 预算触发</span><strong>${totals.staleEscalations} / ${totals.budgetCrossings}</strong></div>
        </div>

        <div class="retro-columns">
          <div class="panel-card">
            <h4>今日交付与拍板</h4>
            <ul class="compact-list">
              ${
                data.deliveries.length === 0 && data.decisions.length === 0
                  ? '<li class="small-note">暂无已交付或已处置审批</li>'
                  : [
                      ...data.deliveries.map(
                        (d) =>
                          `<li><span class="tag-ok">交付</span><div><strong>${escapeHtml(d.title)}</strong> <span class="mono-dim">(${escapeHtml(d.ownerId)})</span></div></li>`,
                      ),
                      ...data.decisions.map(
                        (a) =>
                          `<li><span class="tag-blue">${escapeHtml(a.status)}</span><div><strong>${escapeHtml(a.title)}</strong> ${a.resolutionNote ? `<div class="small-note">${escapeHtml(a.resolutionNote)}</div>` : ''}</div></li>`,
                      ),
                    ].join('')
              }
            </ul>
          </div>

          <div class="panel-card">
            <h4>阻塞风险 & 下一棒待推进</h4>
            <ul class="compact-list">
              ${data.bottlenecks
                .map((b) => `<li><span class="tag-red">风险</span><div>${escapeHtml(b)}</div></li>`)
                .join('')}
              ${data.carryOver
                .map((c) => `<li><span class="tag-amber">待推进</span><div>${escapeHtml(c)}</div></li>`)
                .join('')}
              ${
                data.bottlenecks.length === 0 && data.carryOver.length === 0
                  ? '<li class="small-note">今日无遗留阻塞与待推进项</li>'
                  : ''
              }
            </ul>
          </div>
        </div>

        <div class="retro-md-box">
          <div class="col-head-row">
            <span class="meta-label">Notion 复盘 Markdown 草稿（供 Muse 单点落库）</span>
            <button type="button" class="btn-approve" data-action="copy-retro-md">
              ${retroState.copied ? '✓ 已复制 Markdown' : '复制复盘 Markdown'}
            </button>
          </div>
          <pre class="retro-md-preview">${escapeHtml(data.markdown)}</pre>
        </div>
      </section>
    </div>
  `;
}
