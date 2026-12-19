import { escapeHtml, renderIsometricOffice, renderMemberInspector } from './components/office.js';
import { renderTeamInternalPanel } from './components/internalPanel.js';

const uiState = {
  snapshot: null,
  selectedMemberId: null,
  internalExpanded: false,
  sseConnected: false,
  error: null,
  internalFeedback: null,
};

const rootEl = document.getElementById('app');

async function apiJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function refreshState() {
  try {
    uiState.snapshot = await apiJson('/api/state');
    uiState.error = null;
  } catch (err) {
    uiState.error = err.message;
  }
  render();
}

function renderPrimaryColumns(snapshot) {
  const pendingApprovals = snapshot.approvals.filter((a) => a.status === 'PENDING');
  const inProgressTasks = snapshot.tasks.filter((t) => t.status !== 'DELIVERED');
  const deliveredTasks = snapshot.tasks.filter((t) => t.status === 'DELIVERED');

  const approvalsHtml =
    pendingApprovals.length === 0
      ? '<p class="empty-hint">暂无待拍板项</p>'
      : pendingApprovals
          .map(
            (a) => `
        <div class="item-card item-approval">
          <div class="item-top">
            <span class="tag-amber">${escapeHtml(a.category)}</span>
            <span class="mono-dim">发起：${escapeHtml(a.requesterId)}</span>
          </div>
          <strong>${escapeHtml(a.title)}</strong>
          <p>${escapeHtml(a.summary)}</p>
          <div class="btn-row">
            <button type="button" class="btn-approve" data-action="resolve-approval" data-approval-id="${escapeHtml(a.id)}" data-decision="APPROVED">批准放行</button>
            <button type="button" class="btn-reject" data-action="resolve-approval" data-approval-id="${escapeHtml(a.id)}" data-decision="REJECTED">拒绝拦截</button>
          </div>
        </div>
      `,
          )
          .join('');

  const inProgressHtml = inProgressTasks
    .map(
      (t) => `
      <div class="item-card">
        <div class="item-top">
          <span class="tag-blue">${escapeHtml(t.ownerId)}</span>
          <span class="mono-dim">${escapeHtml(t.id)}</span>
        </div>
        <strong>${escapeHtml(t.title)}</strong>
        <p>${escapeHtml(t.summary)}</p>
        <small class="mono-dim">证据：${escapeHtml(t.evidence)}</small>
      </div>
    `,
    )
    .join('');

  const deliveredHtml = deliveredTasks
    .map(
      (t) => `
      <div class="item-card">
        <div class="item-top">
          <span class="tag-ok">${escapeHtml(t.ownerId)}</span>
          <span class="mono-dim">${escapeHtml(t.id)}</span>
        </div>
        <strong>${escapeHtml(t.title)}</strong>
        <p>${escapeHtml(t.summary)}</p>
        <small class="mono-dim">交付凭证：${escapeHtml(t.evidence)}</small>
      </div>
    `,
    )
    .join('');

  return `
    <section class="primary-columns" aria-label="核心状态三栏">
      <div class="col-card">
        <h3>需要拍板（${pendingApprovals.length}）</h3>
        ${approvalsHtml}
      </div>
      <div class="col-card">
        <h3>进行中（${inProgressTasks.length}）</h3>
        ${inProgressHtml}
      </div>
      <div class="col-card">
        <h3>最近交付（${deliveredTasks.length}）</h3>
        ${deliveredHtml}
      </div>
    </section>
  `;
}

function render() {
  if (!rootEl) return;
  if (!uiState.snapshot) {
    rootEl.innerHTML = `<div class="loading-box">${escapeHtml(uiState.error ?? '正在连接 AI 团队空间实时事件流…')}</div>`;
    return;
  }

  const snap = uiState.snapshot;
  const selectedMember = snap.members.find((m) => m.profile.id === uiState.selectedMemberId) ?? null;

  rootEl.innerHTML = `
    <header class="top-bar">
      <div class="brand-block">
        <h1>AI 团队空间</h1>
        <span class="subtitle">等距像素办公室 · 实时事件同步 · 五模块硬闸门</span>
      </div>
      <div class="top-bar-actions">
        <span class="conn-pill ${uiState.sseConnected ? 'online' : 'offline'}">
          ${uiState.sseConnected ? 'SSE 实时流已连接' : '轮询同步中'}
        </span>
        <button type="button" class="btn-secondary" data-action="refresh">刷新</button>
      </div>
    </header>
    ${uiState.error ? `<div class="error-banner" role="alert">${escapeHtml(uiState.error)}</div>` : ''}
    ${renderIsometricOffice(snap, uiState.selectedMemberId)}
    ${renderMemberInspector(selectedMember)}
    ${renderPrimaryColumns(snap)}
    ${renderTeamInternalPanel(snap, uiState.internalExpanded, uiState.internalFeedback)}
  `;
}

rootEl?.addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  try {
    if (action === 'refresh') {
      await refreshState();
      return;
    }
    if (action === 'select-member') {
      uiState.selectedMemberId = btn.dataset.memberId;
      render();
      return;
    }
    if (action === 'close-inspector') {
      uiState.selectedMemberId = null;
      render();
      return;
    }
    if (action === 'send-heartbeat') {
      const data = await apiJson('/api/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          memberId: btn.dataset.memberId,
          summary: '心跳保活确认（从 STALE 恢复为 FRESH，保持原业务态）',
        }),
      });
      uiState.snapshot = data.snapshot;
      render();
      return;
    }
    if (action === 'send-working') {
      const data = await apiJson('/api/activity', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          memberId: btn.dataset.memberId,
          status: 'WORKING',
          summary: '队长同步：收到真实任务进展事件',
        }),
      });
      uiState.snapshot = data.snapshot;
      render();
      return;
    }
    if (action === 'resolve-approval') {
      const data = await apiJson(`/api/approvals/${encodeURIComponent(btn.dataset.approvalId)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: btn.dataset.decision }),
      });
      uiState.snapshot = data.snapshot;
      render();
      return;
    }
    if (action === 'toggle-internal') {
      uiState.internalExpanded = !uiState.internalExpanded;
      render();
      return;
    }
    if (action === 'commit-inbox') {
      const data = await apiJson(`/api/inbox/${encodeURIComponent(btn.dataset.inboxId)}/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actorId: 'muse' }),
      });
      uiState.snapshot = data.snapshot;
      uiState.internalFeedback = '已由 Muse 验收并单点写入 Notion 总库。';
      render();
      return;
    }
    if (action === 'promote-routine') {
      const data = await apiJson(`/api/routines/${encodeURIComponent(btn.dataset.routineId)}/promote`, {
        method: 'POST',
      });
      uiState.snapshot = data.snapshot;
      uiState.internalFeedback = 'Routine 晋升固化成功。';
      render();
    }
  } catch (err) {
    if (action === 'commit-inbox' || action === 'promote-routine') {
      uiState.internalFeedback = err.message;
    } else {
      uiState.error = err.message;
    }
    render();
  }
});

// Connect SSE stream + periodic STALE wall-clock refresh
if (typeof window !== 'undefined') {
  void refreshState();
  const es = new EventSource('/api/stream');
  es.onopen = () => {
    uiState.sseConnected = true;
    render();
  };
  es.onmessage = (evt) => {
    try {
      uiState.snapshot = JSON.parse(evt.data);
      uiState.error = null;
      render();
    } catch {
      // ignore non-JSON keepalive
    }
  };
  es.onerror = () => {
    uiState.sseConnected = false;
    render();
  };
  window.setInterval(() => {
    void refreshState();
  }, 5_000);
}
