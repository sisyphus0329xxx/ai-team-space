import { escapeHtml } from './office.js';

const CATEGORY_LABELS = {
  ALL: '全部',
  MONEY: '资金 MONEY',
  PUBLISH: '发布 PUBLISH',
  DELETE: '删除 DELETE',
  AUTH: '授权 AUTH',
  FREE_PII: '外发脱敏 FREE_PII',
};

const STATUS_BADGES = {
  PENDING: { text: '待拍板', cls: 'tag-amber' },
  APPROVED: { text: '已批准', cls: 'tag-ok' },
  REJECTED: { text: '已拒绝', cls: 'tag-red' },
  CHANGES_REQUESTED: { text: '打回修改', cls: 'tag-blue' },
};

export function renderApprovalDrawer(snapshot, drawerState) {
  if (!drawerState.open) return '';

  const allApprovals = snapshot.approvals ?? [];
  const pendingTotal = allApprovals.filter((a) => a.status === 'PENDING').length;
  const historyTotal = allApprovals.length - pendingTotal;

  const filtered = allApprovals.filter((a) => {
    if (drawerState.tab === 'PENDING' && a.status !== 'PENDING') return false;
    if (drawerState.tab === 'HISTORY' && a.status === 'PENDING') return false;
    if (drawerState.category !== 'ALL' && a.category !== drawerState.category) return false;
    return true;
  });

  const selectedIds = drawerState.selectedIds ?? new Set();
  const visiblePendingIds = filtered.filter((a) => a.status === 'PENDING').map((a) => a.id);
  const selectedPendingCount = visiblePendingIds.filter((id) => selectedIds.has(id)).length;

  const categoryTabsHtml = Object.entries(CATEGORY_LABELS)
    .map(
      ([key, label]) => `
      <button type="button"
        class="chip-btn ${drawerState.category === key ? 'active' : ''}"
        data-action="drawer-filter-category"
        data-category="${key}">
        ${label}
      </button>
    `,
    )
    .join('');

  const cardsHtml =
    filtered.length === 0
      ? '<div class="drawer-empty">当前筛选条件下暂无审批记录</div>'
      : filtered
          .map((a) => {
            const badge = STATUS_BADGES[a.status] ?? { text: a.status, cls: 'tag-muted' };
            const isFocused = drawerState.focusId === a.id;
            const checked = selectedIds.has(a.id);
            const draftNote = drawerState.notes?.[a.id] ?? '';
            return `
              <article class="drawer-card ${isFocused ? 'is-focused' : ''}" data-approval-card="${escapeHtml(a.id)}">
                <div class="drawer-card-top">
                  <div class="drawer-card-tags">
                    ${
                      a.status === 'PENDING'
                        ? `<input type="checkbox" data-action="drawer-toggle-select" data-approval-id="${escapeHtml(a.id)}" ${checked ? 'checked' : ''} aria-label="选中批量审批" />`
                        : ''
                    }
                    <span class="tag-amber">${escapeHtml(CATEGORY_LABELS[a.category] ?? a.category)}</span>
                    <span class="${badge.cls}">${badge.text}</span>
                    <span class="mono-dim">${escapeHtml(a.requesterId)} · ${escapeHtml(a.taskId)}</span>
                  </div>
                  <span class="mono-dim">${new Date(a.createdAt).toLocaleTimeString()}</span>
                </div>

                <h4>${escapeHtml(a.title)}</h4>
                <p class="drawer-summary">${escapeHtml(a.summary)}</p>

                <div class="drawer-meta-list">
                  <div><strong>不可逆影响：</strong>${escapeHtml(a.irreversibleImpact)}</div>
                  <div><strong>回滚点：</strong><code>${escapeHtml(a.rollbackPoint)}</code></div>
                  <div><strong>核验依据：</strong>${escapeHtml(a.evidenceRef)}</div>
                </div>

                ${
                  a.status === 'PENDING'
                    ? `
                  <div class="drawer-dispose-box">
                    <input type="text"
                      class="drawer-note-input"
                      data-approval-note="${escapeHtml(a.id)}"
                      placeholder="填写处置意见（打回修改必填，批准/拒绝选填）"
                      value="${escapeHtml(draftNote)}" />
                    <div class="btn-row">
                      <button type="button" class="btn-approve" data-action="drawer-resolve" data-approval-id="${escapeHtml(a.id)}" data-decision="APPROVED">批准放行</button>
                      <button type="button" class="btn-primary" data-action="drawer-resolve" data-approval-id="${escapeHtml(a.id)}" data-decision="CHANGES_REQUESTED">打回修改</button>
                      <button type="button" class="btn-reject" data-action="drawer-resolve" data-approval-id="${escapeHtml(a.id)}" data-decision="REJECTED">拒绝拦截</button>
                    </div>
                  </div>`
                    : `
                  <div class="drawer-resolved-meta">
                    <span>处置人：${escapeHtml(a.resolvedBy ?? 'user')} · ${a.resolvedAt ? new Date(a.resolvedAt).toLocaleTimeString() : ''}</span>
                    ${a.resolutionNote ? `<div>意见：${escapeHtml(a.resolutionNote)}</div>` : ''}
                  </div>`
                }
              </article>
            `;
          })
          .join('');

  return `
    <div class="drawer-backdrop" data-action="close-approval-drawer" role="presentation">
      <aside class="approval-drawer" role="dialog" aria-modal="true" aria-label="集中审批队列抽屉" data-stop-propagation="true">
        <header class="drawer-header">
          <div>
            <h3>集中审批队列 · 硬闸门处置</h3>
            <span class="small-note">资金 / 发布 / 删除 / 授权 / Free脱敏 统一入口（快捷键 A 开关，Esc 关闭）</span>
          </div>
          <button type="button" class="icon-btn" data-action="close-approval-drawer" aria-label="关闭审批抽屉">✕</button>
        </header>

        <div class="drawer-tabs">
          <button type="button" class="tab-btn ${drawerState.tab === 'PENDING' ? 'active' : ''}" data-action="drawer-tab" data-tab="PENDING">
            待拍板 (${pendingTotal})
          </button>
          <button type="button" class="tab-btn ${drawerState.tab === 'HISTORY' ? 'active' : ''}" data-action="drawer-tab" data-tab="HISTORY">
            已处置 (${historyTotal})
          </button>
        </div>

        <div class="drawer-chips">${categoryTabsHtml}</div>

        ${
          drawerState.tab === 'PENDING' && selectedPendingCount > 0
            ? `
          <div class="drawer-batch-bar">
            <span>已选中 ${selectedPendingCount} 项待拍板</span>
            <div class="btn-row">
              <button type="button" class="btn-approve" data-action="drawer-batch-resolve" data-decision="APPROVED">批量批准 (${selectedPendingCount})</button>
              <button type="button" class="btn-reject" data-action="drawer-batch-resolve" data-decision="REJECTED">批量拒绝</button>
            </div>
          </div>`
            : ''
        }

        ${drawerState.feedback ? `<div class="feedback-banner" role="status">${escapeHtml(drawerState.feedback)}</div>` : ''}

        <div class="drawer-list">${cardsHtml}</div>
      </aside>
    </div>
  `;
}
