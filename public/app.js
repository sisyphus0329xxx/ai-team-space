import { escapeHtml, renderIsometricOffice, renderMemberInspector } from './components/office.js';
import { renderTeamInternalPanel } from './components/internalPanel.js';
import { renderApprovalDrawer } from './components/approvalDrawer.js';
import { renderBudgetBar } from './components/budgetBar.js';
import { renderProjectFilterBar, renderRetroModal } from './components/retroModal.js';
import { renderReplayBar } from './components/replayBar.js';
import { renderMcpConnectorModal } from './components/mcpConnectorModal.js';
import { filterSnapshotByProject } from '/shared/retrospective.js';
import { reconstructSnapshotAtFrame } from '/shared/replayEngine.js';

const uiState = {
  snapshot: null,
  selectedMemberId: null,
  activeProjectId: 'ALL',
  internalExpanded: false,
  budgetDetailExpanded: false,
  focusAlertsOnly: false,
  sseConnected: false,
  error: null,
  internalFeedback: null,
  approvalDrawer: {
    open: false,
    tab: 'PENDING',
    category: 'ALL',
    focusId: null,
    selectedIds: new Set(),
    notes: {},
    feedback: null,
  },
  retroModal: {
    open: false,
    data: null,
    copied: false,
  },
  mcpModal: {
    open: false,
    loading: false,
    data: null,
    selectedMemberId: 'claude',
    platform: 'gemini',
    customEndpoint: '',
    revealedByMember: {},
    copiedKey: null,
    testRunning: false,
    testResult: null,
    feedback: null,
  },
  replay: {
    active: false,
    sourceId: 'drill-approval-chain',
    title: '演练1：审批硬闸门全链路',
    frames: [],
    frameIndex: 0,
    playing: false,
    speed: 1,
    timerId: null,
  },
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
            <button type="button" class="btn-primary" data-action="open-approval-drawer" data-approval-id="${escapeHtml(a.id)}">进抽屉处置</button>
            <button type="button" class="btn-approve" data-action="resolve-approval" data-approval-id="${escapeHtml(a.id)}" data-decision="APPROVED">快速批准</button>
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
        <div class="col-head-row">
          <h3>需要拍板（${pendingApprovals.length}）</h3>
          <button type="button" class="btn-xs" data-action="open-approval-drawer">集中抽屉</button>
        </div>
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

function stopReplayTimer() {
  if (uiState.replay.timerId) {
    window.clearInterval(uiState.replay.timerId);
    uiState.replay.timerId = null;
  }
  uiState.replay.playing = false;
}

function startReplayTimer() {
  stopReplayTimer();
  uiState.replay.playing = true;
  const intervalMs = Math.max(300, Math.round(1400 / uiState.replay.speed));
  uiState.replay.timerId = window.setInterval(() => {
    if (!uiState.replay.active || uiState.replay.frames.length === 0) {
      stopReplayTimer();
      return;
    }
    if (uiState.replay.frameIndex >= uiState.replay.frames.length - 1) {
      stopReplayTimer();
      render();
      return;
    }
    uiState.replay.frameIndex += 1;
    render();
  }, intervalMs);
}

function render() {
  if (!rootEl) return;
  if (!uiState.snapshot) {
    rootEl.innerHTML = `<div class="loading-box">${escapeHtml(uiState.error ?? '正在连接 AI 团队空间实时事件流…')}</div>`;
    return;
  }

  const rawSnap =
    uiState.replay.active && uiState.replay.frames.length > 0
      ? reconstructSnapshotAtFrame(uiState.replay.frames, uiState.replay.frameIndex, {
          baseTasks: uiState.snapshot.tasks,
          baseHandoffs: uiState.snapshot.handoffs,
          baseDigest: uiState.snapshot.digest,
          baseRoutines: uiState.snapshot.routines,
          baseNotionInbox: uiState.snapshot.notionInbox,
        })
      : uiState.snapshot;

  const snap = filterSnapshotByProject(rawSnap, uiState.activeProjectId);
  const selectedMember = snap.members.find((m) => m.profile.id === uiState.selectedMemberId) ?? null;
  const pendingCount = snap.approvals.filter((a) => a.status === 'PENDING').length;

  rootEl.innerHTML = `
    <header class="top-bar">
      <div class="brand-block">
        <h1>AI 团队空间</h1>
        <span class="subtitle">等距像素办公室 · 统一事件总线 · 分层 STALE · 集中审批 · 预算熔断 · 项目复盘 · 演练回放</span>
      </div>
      <div class="top-bar-actions">
        <button type="button"
          class="btn-secondary"
          data-action="open-mcp-modal">
          🔌 MCP 接入
        </button>
        <button type="button"
          class="btn-secondary ${uiState.replay.active ? 'btn-primary' : ''}"
          data-action="toggle-replay-mode">
          🎬 ${uiState.replay.active ? '退出回放' : '演练回放'}
        </button>
        <button type="button"
          class="btn-approval-trigger ${pendingCount > 0 ? 'has-pending' : ''}"
          data-action="open-approval-drawer">
          <span class="pulse-dot" aria-hidden="true"></span>
          审批队列（${pendingCount}）
        </button>
        <span class="conn-pill ${uiState.sseConnected ? 'online' : 'offline'}">
          ${uiState.sseConnected ? 'SSE 实时流已连接' : '轮询同步中'}
        </span>
        <button type="button" class="btn-secondary" data-action="refresh">刷新</button>
      </div>
    </header>
    ${uiState.error ? `<div class="error-banner" role="alert">${escapeHtml(uiState.error)}</div>` : ''}
    ${renderReplayBar(uiState.replay)}
    ${renderProjectFilterBar(snap.projects, uiState.activeProjectId)}
    ${renderBudgetBar(snap.budget, uiState.budgetDetailExpanded)}
    ${renderIsometricOffice(snap, uiState.selectedMemberId, {
      focusAlertsOnly: uiState.focusAlertsOnly,
      activeProjectId: uiState.activeProjectId,
    })}
    ${renderMemberInspector(selectedMember)}
    ${renderPrimaryColumns(snap)}
    ${renderTeamInternalPanel(snap, uiState.internalExpanded, uiState.internalFeedback, uiState.mcpModal.data)}
    ${renderApprovalDrawer(snap, uiState.approvalDrawer)}
    ${renderRetroModal(uiState.retroModal)}
    ${renderMcpConnectorModal(uiState.mcpModal)}
  `;
}

rootEl?.addEventListener('input', (event) => {
  const input = event.target.closest('[data-approval-note]');
  if (input) {
    uiState.approvalDrawer.notes[input.dataset.approvalNote] = input.value;
    return;
  }
  const mcpUrlInput = event.target.closest('[data-mcp-endpoint-input]');
  if (mcpUrlInput) {
    const start = mcpUrlInput.selectionStart;
    const end = mcpUrlInput.selectionEnd;
    uiState.mcpModal.customEndpoint = mcpUrlInput.value;
    render();
    const restored = rootEl.querySelector('[data-mcp-endpoint-input]');
    if (restored) {
      restored.focus();
      if (typeof start === 'number' && typeof end === 'number') {
        restored.setSelectionRange(start, end);
      }
    }
    return;
  }
  const slider = event.target.closest('[data-replay-slider]');
  if (slider) {
    stopReplayTimer();
    uiState.replay.frameIndex = Number(slider.value);
    render();
  }
});

rootEl?.addEventListener('click', async (event) => {
  const target = event.target;
  if (
    target.closest('[data-stop-propagation="true"]') &&
    (target.dataset.action === 'close-approval-drawer' ||
      target.dataset.action === 'close-retro-modal' ||
      target.dataset.action === 'close-mcp-modal') &&
    !target.classList.contains('icon-btn')
  ) {
    return;
  }
  const btn = target.closest('[data-action]');
  if (!btn) return;
  if ((btn.classList.contains('drawer-backdrop') || btn.classList.contains('modal-backdrop')) && target !== btn) {
    return;
  }
  const action = btn.dataset.action;

  try {
    if (action === 'refresh') {
      await refreshState();
      return;
    }
    if (action === 'toggle-replay-mode') {
      if (uiState.replay.active) {
        stopReplayTimer();
        uiState.replay.active = false;
        render();
        return;
      }
      const data = await apiJson('/api/replay/drill/drill-approval-chain', { method: 'POST' });
      uiState.replay.active = true;
      uiState.replay.sourceId = data.scenario.id;
      uiState.replay.title = data.scenario.name;
      uiState.replay.frames = data.frames;
      uiState.replay.frameIndex = 0;
      render();
      return;
    }
    if (action === 'exit-replay') {
      stopReplayTimer();
      uiState.replay.active = false;
      render();
      return;
    }
    if (action === 'replay-load-drill') {
      stopReplayTimer();
      const id = btn.dataset.scenarioId;
      const data = await apiJson(`/api/replay/drill/${encodeURIComponent(id)}`, { method: 'POST' });
      uiState.replay.active = true;
      uiState.replay.sourceId = data.scenario.id;
      uiState.replay.title = data.scenario.name;
      uiState.replay.frames = data.frames;
      uiState.replay.frameIndex = 0;
      render();
      return;
    }
    if (action === 'replay-load-live') {
      stopReplayTimer();
      const data = await apiJson('/api/replay/timeline');
      uiState.replay.active = true;
      uiState.replay.sourceId = 'live';
      uiState.replay.title = '实时事件总线时间轴回放（只读）';
      uiState.replay.frames = data.frames;
      uiState.replay.frameIndex = Math.max(0, data.frames.length - 1);
      render();
      return;
    }
    if (action === 'replay-step') {
      stopReplayTimer();
      const delta = Number(btn.dataset.delta ?? 0);
      uiState.replay.frameIndex = Math.max(
        0,
        Math.min(uiState.replay.frames.length - 1, uiState.replay.frameIndex + delta),
      );
      render();
      return;
    }
    if (action === 'replay-seek') {
      stopReplayTimer();
      uiState.replay.frameIndex = Number(btn.dataset.frameIndex ?? 0);
      render();
      return;
    }
    if (action === 'replay-toggle-play') {
      if (uiState.replay.playing) {
        stopReplayTimer();
      } else {
        if (uiState.replay.frameIndex >= uiState.replay.frames.length - 1) {
          uiState.replay.frameIndex = 0;
        }
        startReplayTimer();
      }
      render();
      return;
    }
    if (action === 'replay-speed') {
      uiState.replay.speed = Number(btn.dataset.speed ?? 1);
      if (uiState.replay.playing) startReplayTimer();
      render();
      return;
    }
    if (action === 'select-project') {
      uiState.activeProjectId = btn.dataset.projectId ?? 'ALL';
      render();
      return;
    }
    if (action === 'open-retro-modal') {
      uiState.retroModal.open = true;
      uiState.retroModal.data = null;
      uiState.retroModal.copied = false;
      render();
      const qs = uiState.activeProjectId !== 'ALL' ? `?projectId=${encodeURIComponent(uiState.activeProjectId)}` : '';
      uiState.retroModal.data = await apiJson(`/api/retrospective/today${qs}`);
      render();
      return;
    }
    if (action === 'close-retro-modal') {
      uiState.retroModal.open = false;
      render();
      return;
    }
    if (action === 'copy-retro-md') {
      const md = uiState.retroModal.data?.markdown ?? '';
      if (navigator.clipboard && md) {
        await navigator.clipboard.writeText(md);
      }
      uiState.retroModal.copied = true;
      render();
      return;
    }
    if (action === 'toggle-focus-alerts') {
      uiState.focusAlertsOnly = !uiState.focusAlertsOnly;
      render();
      return;
    }
    if (action === 'toggle-budget-detail') {
      uiState.budgetDetailExpanded = !uiState.budgetDetailExpanded;
      render();
      return;
    }
    if (action === 'budget-simulate') {
      const tokens = Number(btn.dataset.tokens ?? 150000);
      const data = await apiJson('/api/budget/usage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          memberId: 'gemini',
          tokens,
          summary: `深度研报调用上报 +${tokens.toLocaleString()} tokens`,
        }),
      });
      uiState.snapshot = data.snapshot;
      render();
      return;
    }
    if (action === 'budget-override') {
      const data = await apiJson('/api/budget/override', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          extraTokens: 300_000,
          reason: '用户确认阶段性加额放行',
        }),
      });
      uiState.snapshot = data.snapshot;
      uiState.error = null;
      render();
      return;
    }
    if (action === 'open-approval-drawer') {
      uiState.approvalDrawer.open = true;
      uiState.approvalDrawer.tab = 'PENDING';
      uiState.approvalDrawer.focusId = btn.dataset.approvalId ?? null;
      uiState.approvalDrawer.feedback = null;
      render();
      return;
    }
    if (action === 'close-approval-drawer') {
      uiState.approvalDrawer.open = false;
      render();
      return;
    }
    if (action === 'drawer-tab') {
      uiState.approvalDrawer.tab = btn.dataset.tab;
      render();
      return;
    }
    if (action === 'drawer-filter-category') {
      uiState.approvalDrawer.category = btn.dataset.category;
      render();
      return;
    }
    if (action === 'drawer-toggle-select') {
      const id = btn.dataset.approvalId;
      if (uiState.approvalDrawer.selectedIds.has(id)) {
        uiState.approvalDrawer.selectedIds.delete(id);
      } else {
        uiState.approvalDrawer.selectedIds.add(id);
      }
      render();
      return;
    }
    if (action === 'drawer-resolve') {
      const id = btn.dataset.approvalId;
      const decision = btn.dataset.decision;
      const note = uiState.approvalDrawer.notes[id] ?? '';
      const data = await apiJson(`/api/approvals/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, note }),
      });
      uiState.snapshot = data.snapshot;
      uiState.approvalDrawer.selectedIds.delete(id);
      uiState.approvalDrawer.feedback = `已处置 ${id} → ${decision}`;
      render();
      return;
    }
    if (action === 'drawer-batch-resolve') {
      const ids = [...uiState.approvalDrawer.selectedIds];
      const decision = btn.dataset.decision;
      const data = await apiJson('/api/approvals/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, decision }),
      });
      uiState.snapshot = data.snapshot;
      uiState.approvalDrawer.selectedIds.clear();
      const okCount = data.results.filter((r) => r.ok).length;
      uiState.approvalDrawer.feedback = `批量处置完成：${okCount}/${ids.length} 条 → ${decision}`;
      render();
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
    if (action === 'open-mcp-modal') {
      uiState.mcpModal.open = true;
      uiState.mcpModal.feedback = null;
      uiState.mcpModal.testResult = null;
      render();
      uiState.mcpModal.data = await apiJson('/api/mcp/connectors');
      if (!uiState.mcpModal.customEndpoint) {
        uiState.mcpModal.customEndpoint = uiState.mcpModal.data.endpointUrl || `${window.location.origin}/mcp`;
      }
      render();
      return;
    }
    if (action === 'close-mcp-modal') {
      uiState.mcpModal.open = false;
      render();
      return;
    }
    if (action === 'mcp-select-member') {
      uiState.mcpModal.selectedMemberId = btn.dataset.memberId;
      uiState.mcpModal.testResult = null;
      uiState.mcpModal.feedback = null;
      render();
      return;
    }
    if (action === 'mcp-select-platform') {
      uiState.mcpModal.platform = btn.dataset.platform;
      render();
      return;
    }
    if (action === 'mcp-reveal-token') {
      const memberId = btn.dataset.memberId;
      const revealed = await apiJson(`/api/mcp/connectors/${encodeURIComponent(memberId)}/reveal`, {
        method: 'POST',
      });
      uiState.mcpModal.revealedByMember[memberId] = revealed;
      uiState.mcpModal.feedback = `已加载 ${revealed.name} 专属 Bearer Token。`;
      render();
      return;
    }
    if (action === 'mcp-rotate-token') {
      const memberId = btn.dataset.memberId;
      const rotated = await apiJson(`/api/mcp/connectors/${encodeURIComponent(memberId)}/rotate`, {
        method: 'POST',
      });
      uiState.mcpModal.revealedByMember[memberId] = rotated;
      uiState.mcpModal.data = await apiJson('/api/mcp/connectors');
      uiState.mcpModal.testResult = null;
      uiState.mcpModal.feedback = `已轮换 ${rotated.name} 的 Bearer Token，旧 Token 与旧会话已立即失效。`;
      render();
      return;
    }
    if (action === 'mcp-copy-text') {
      const value = btn.dataset.copyValue ?? '';
      if (navigator.clipboard && value) {
        await navigator.clipboard.writeText(value);
      }
      uiState.mcpModal.copiedKey = btn.dataset.copyKey ?? 'copied';
      render();
      window.setTimeout(() => {
        if (uiState.mcpModal.copiedKey === (btn.dataset.copyKey ?? 'copied')) {
          uiState.mcpModal.copiedKey = null;
          render();
        }
      }, 2000);
      return;
    }
    if (action === 'mcp-revoke-oauth-grant') {
      const grantId = btn.dataset.grantId;
      await apiJson(`/api/mcp/oauth/grants/${encodeURIComponent(grantId)}/revoke`, {
        method: 'POST',
      });
      uiState.mcpModal.data = await apiJson('/api/mcp/connectors');
      uiState.mcpModal.feedback = `已吊销 OAuth 授权 ${grantId}，关联 Token 与活跃会话已失效。`;
      render();
      return;
    }
    if (action === 'mcp-run-oauth-self-test') {
      const memberId = btn.dataset.memberId;
      uiState.mcpModal.testRunning = true;
      uiState.mcpModal.testResult = null;
      uiState.mcpModal.feedback = null;
      render();
      const startedAt = performance.now();
      let sessionId = null;
      let accessToken = null;
      let refreshToken = null;
      let clientId = null;
      try {
        if (!window.crypto?.subtle) {
          throw new Error('当前页面不支持 Web Crypto SubtleCrypto（请使用 HTTPS 或 localhost 访问以执行 PKCE S256 自检）');
        }
        const toBase64Url = (bytes) =>
          btoa(String.fromCharCode(...new Uint8Array(bytes)))
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/g, '');

        const prm = await apiJson('/.well-known/oauth-protected-resource');
        const asMeta = await apiJson('/.well-known/oauth-authorization-server');
        if (!asMeta.code_challenge_methods_supported?.includes('S256')) {
          throw new Error('授权服务器元数据未声明支持 PKCE S256');
        }

        let revealed = uiState.mcpModal.revealedByMember[memberId];
        if (!revealed) {
          revealed = await apiJson(`/api/mcp/connectors/${encodeURIComponent(memberId)}/reveal`, {
            method: 'POST',
          });
          uiState.mcpModal.revealedByMember[memberId] = revealed;
        }

        const redirectUri = `${window.location.origin}/oauth/self-test-callback`;
        const regRes = await fetch('/oauth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Browser OAuth Self-Test',
            redirect_uris: [redirectUri],
            token_endpoint_auth_method: 'none',
          }),
        });
        const regBody = await regRes.json();
        if (!regRes.ok) {
          throw new Error(regBody.error_description ?? regBody.error ?? `DCR HTTP ${regRes.status}`);
        }
        clientId = regBody.client_id;

        const verifierBytes = new Uint8Array(32);
        window.crypto.getRandomValues(verifierBytes);
        const codeVerifier = toBase64Url(verifierBytes);
        const challengeDigest = await window.crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(codeVerifier),
        );
        const codeChallenge = toBase64Url(challengeDigest);
        const stateBytes = new Uint8Array(12);
        window.crypto.getRandomValues(stateBytes);
        const oauthState = toBase64Url(stateBytes);

        const authUrl = new URL('/oauth/authorize', window.location.origin);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('code_challenge', codeChallenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('scope', 'mcp:read offline_access');
        authUrl.searchParams.set('state', oauthState);
        authUrl.searchParams.set('resource', prm.resource);

        const getAuthRes = await fetch(authUrl.pathname + authUrl.search, {
          credentials: 'same-origin',
        });
        if (!getAuthRes.ok) {
          throw new Error(`/oauth/authorize GET HTTP ${getAuthRes.status}`);
        }
        const authHtml = await getAuthRes.text();
        const requestIdMatch = authHtml.match(/name="request_id"\s+value="([^"]*)"/);
        const csrfMatch = authHtml.match(/name="csrf_token"\s+value="([^"]*)"/);
        if (!requestIdMatch || !csrfMatch) {
          throw new Error('未能从授权页提取 request_id / csrf_token');
        }

        const consentRes = await fetch('/oauth/authorize', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: new URLSearchParams({
            request_id: requestIdMatch[1],
            csrf_token: csrfMatch[1],
            member_id: memberId,
            credential: revealed.token,
            decision: 'approve',
          }),
        });
        const consentBody = await consentRes.json();
        if (!consentRes.ok || !consentBody.code) {
          throw new Error(consentBody.error_description ?? consentBody.error ?? `Consent HTTP ${consentRes.status}`);
        }

        const tokenRes = await fetch('/oauth/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: clientId,
            code: consentBody.code,
            redirect_uri: redirectUri,
            code_verifier: codeVerifier,
            resource: prm.resource,
          }),
        });
        const tokenBody = await tokenRes.json();
        if (!tokenRes.ok || !tokenBody.access_token) {
          throw new Error(tokenBody.error_description ?? tokenBody.error ?? `Token HTTP ${tokenRes.status}`);
        }
        accessToken = tokenBody.access_token;
        refreshToken = tokenBody.refresh_token;

        const authHeaders = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${accessToken}`,
        };

        const initRes = await fetch('/mcp', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'browser-oauth-self-test', version: '1.0.0' },
            },
          }),
        });
        const initBody = await initRes.json();
        if (!initRes.ok || initBody.error) {
          throw new Error(initBody.error?.message ?? `initialize HTTP ${initRes.status}`);
        }
        sessionId = initRes.headers.get('mcp-session-id');
        const sessionHeaders = {
          ...authHeaders,
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        };

        const notifRes = await fetch('/mcp', {
          method: 'POST',
          headers: sessionHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        });
        if (notifRes.status !== 202) {
          throw new Error(`notifications/initialized expected 202, got ${notifRes.status}`);
        }

        const listRes = await fetch('/mcp', {
          method: 'POST',
          headers: sessionHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        });
        const listBody = await listRes.json();
        const tools = (listBody.result?.tools ?? []).map((t) => t.name);

        const stateRes = await fetch('/mcp', {
          method: 'POST',
          headers: sessionHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'get_state', arguments: { includeEvents: false } },
          }),
        });
        const stateBody = await stateRes.json();
        if (stateBody.result?.isError) {
          throw new Error(stateBody.result.content?.[0]?.text ?? 'get_state failed');
        }
        const memberCount = stateBody.result?.structuredContent?.members?.length ?? 0;

        if (sessionId) {
          await fetch('/mcp', {
            method: 'DELETE',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Mcp-Session-Id': sessionId,
            },
          });
        }
        if (refreshToken && clientId) {
          await fetch('/oauth/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: clientId, token: refreshToken }),
          });
        }

        uiState.mcpModal.testResult = {
          ok: true,
          mode: 'OAuth 2.1 PKCE',
          protocolVersion: initBody.result?.protocolVersion ?? '2025-06-18',
          sessionId: sessionId ?? 'stateless',
          tools,
          memberCount,
          latencyMs: Math.round(performance.now() - startedAt),
        };
        uiState.mcpModal.data = await apiJson('/api/mcp/connectors');
      } catch (testErr) {
        uiState.mcpModal.testResult = { ok: false, mode: 'OAuth 2.1 PKCE', error: testErr.message };
      } finally {
        uiState.mcpModal.testRunning = false;
        render();
      }
      return;
    }
    if (action === 'mcp-run-self-test') {
      const memberId = btn.dataset.memberId;
      uiState.mcpModal.testRunning = true;
      uiState.mcpModal.testResult = null;
      uiState.mcpModal.feedback = null;
      render();
      const startedAt = performance.now();
      let sessionId = null;
      try {
        let revealed = uiState.mcpModal.revealedByMember[memberId];
        if (!revealed) {
          revealed = await apiJson(`/api/mcp/connectors/${encodeURIComponent(memberId)}/reveal`, {
            method: 'POST',
          });
          uiState.mcpModal.revealedByMember[memberId] = revealed;
        }
        const authHeaders = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${revealed.token}`,
        };

        const initRes = await fetch('/mcp', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'browser-self-test', version: '1.0.0' },
            },
          }),
        });
        const initBody = await initRes.json();
        if (!initRes.ok || initBody.error) {
          throw new Error(initBody.error?.message ?? `initialize HTTP ${initRes.status}`);
        }
        sessionId = initRes.headers.get('mcp-session-id');
        const sessionHeaders = {
          ...authHeaders,
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        };

        const notifRes = await fetch('/mcp', {
          method: 'POST',
          headers: sessionHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        });
        if (notifRes.status !== 202) {
          throw new Error(`notifications/initialized expected 202, got ${notifRes.status}`);
        }

        const listRes = await fetch('/mcp', {
          method: 'POST',
          headers: sessionHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        });
        const listBody = await listRes.json();
        const tools = (listBody.result?.tools ?? []).map((t) => t.name);

        const stateRes = await fetch('/mcp', {
          method: 'POST',
          headers: sessionHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'get_state', arguments: { includeEvents: false } },
          }),
        });
        const stateBody = await stateRes.json();
        if (stateBody.result?.isError) {
          throw new Error(stateBody.result.content?.[0]?.text ?? 'get_state failed');
        }
        const memberCount = stateBody.result?.structuredContent?.members?.length ?? 0;

        if (sessionId) {
          await fetch('/mcp', {
            method: 'DELETE',
            headers: {
              Authorization: `Bearer ${revealed.token}`,
              'Mcp-Session-Id': sessionId,
            },
          });
        }

        uiState.mcpModal.testResult = {
          ok: true,
          mode: 'Bearer',
          protocolVersion: initBody.result?.protocolVersion ?? '2025-06-18',
          sessionId: sessionId ?? 'stateless',
          tools,
          memberCount,
          latencyMs: Math.round(performance.now() - startedAt),
        };
        uiState.mcpModal.data = await apiJson('/api/mcp/connectors');
      } catch (testErr) {
        uiState.mcpModal.testResult = { ok: false, mode: 'Bearer', error: testErr.message };
      } finally {
        uiState.mcpModal.testRunning = false;
        render();
      }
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
    if (action.startsWith('drawer-')) {
      uiState.approvalDrawer.feedback = `处置拦截：${err.message}`;
    } else if (action.startsWith('mcp-') || action === 'open-mcp-modal') {
      uiState.mcpModal.feedback = `MCP 操作失败：${err.message}`;
    } else if (action === 'commit-inbox' || action === 'promote-routine') {
      uiState.internalFeedback = err.message;
    } else {
      uiState.error = err.message;
    }
    render();
  }
});

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', (e) => {
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if (e.key === 'a' || e.key === 'A') {
      uiState.approvalDrawer.open = !uiState.approvalDrawer.open;
      render();
    } else if (e.key === 'Escape' && (uiState.approvalDrawer.open || uiState.mcpModal.open)) {
      uiState.approvalDrawer.open = false;
      uiState.mcpModal.open = false;
      render();
    }
  });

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
      // ignore heartbeat frames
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
