import { AURA_LEGEND, resolveWorkstationAura } from '/shared/auraMap.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const STATUS_LABELS = {
  WORKING: '工作中',
  WAITING_APPROVAL: '等拍板',
  NEEDS_YOU: '需要你',
  IDLE: '空闲打盹',
  STALE: 'STALE >60s',
  PAUSED_BUDGET: '预算熔断暂停',
  BLOCKED: '阻塞',
  DONE: '已交付',
};

function renderPixelAvatar(profile, status, animate) {
  const raisedHand = status === 'NEEDS_YOU';
  const typing = status === 'WORKING' && animate;
  const closedEyes = status === 'IDLE' || status === 'STALE' || status === 'PAUSED_BUDGET';

  return `
    <svg viewBox="0 0 32 32" width="46" height="46"
      class="pixel-avatar ${typing ? 'is-typing' : ''} ${!animate ? 'is-frozen' : ''}"
      shape-rendering="crispEdges" aria-hidden="true">
      ${
        profile.isCaptain
          ? `
        <rect x="11" y="2" width="2" height="2" fill="#facc15" />
        <rect x="15" y="1" width="2" height="3" fill="#facc15" />
        <rect x="19" y="2" width="2" height="2" fill="#facc15" />
        <rect x="11" y="4" width="10" height="2" fill="#eab308" />`
          : ''
      }
      <rect x="10" y="6" width="12" height="4" fill="${profile.hairColor}" />
      <rect x="9" y="8" width="2" height="5" fill="${profile.hairColor}" />
      <rect x="21" y="8" width="2" height="5" fill="${profile.hairColor}" />
      <rect x="11" y="9" width="10" height="7" fill="#fde68a" />
      ${
        closedEyes
          ? `<rect x="12" y="12" width="3" height="1" fill="#334155" />
             <rect x="17" y="12" width="3" height="1" fill="#334155" />`
          : `<rect x="13" y="11" width="2" height="2" fill="#0f172a" />
             <rect x="17" y="11" width="2" height="2" fill="#0f172a" />`
      }
      <rect x="10" y="16" width="12" height="8" fill="${profile.shirtColor}" />
      <rect x="14" y="17" width="4" height="5" fill="${profile.accentColor}" />
      ${
        raisedHand
          ? `<rect x="7" y="16" width="3" height="6" fill="${profile.shirtColor}" />
             <rect x="22" y="8" width="3" height="10" fill="${profile.shirtColor}" />
             <rect x="22" y="6" width="3" height="2" fill="#fde68a" />`
          : `<rect x="7" y="17" width="3" height="6" fill="${profile.shirtColor}" />
             <rect x="22" y="17" width="3" height="6" fill="${profile.shirtColor}" />`
      }
      <rect x="11" y="24" width="4" height="5" fill="#1e293b" />
      <rect x="17" y="24" width="4" height="5" fill="#1e293b" />
    </svg>
  `;
}

function getBubbleGlyph(status) {
  switch (status) {
    case 'WORKING':
      return '⌨️';
    case 'WAITING_APPROVAL':
      return '?';
    case 'NEEDS_YOU':
      return '✋';
    case 'PAUSED_BUDGET':
      return '⛔';
    case 'BLOCKED':
      return '!';
    case 'IDLE':
      return 'Zzz';
    case 'STALE':
      return 'STALE';
    case 'DONE':
      return '✓';
    default:
      return '•';
  }
}

export function renderIsometricOffice(snapshot, selectedMemberId, options = {}) {
  const focusAlertsOnly = Boolean(options.focusAlertsOnly);
  const activeProjectId = options.activeProjectId ?? 'ALL';
  const budgetByMember = snapshot.budget?.byMember ?? {};

  const desksHtml = snapshot.members
    .map((m) => {
      const { profile, status, animationActive, isStale } = m;
      const aura = resolveWorkstationAura(m);
      const selectedClass = selectedMemberId === profile.id ? 'is-selected' : '';
      const captainClass = profile.isCaptain ? 'is-captain' : '';
      const staleClass = isStale ? 'is-stale' : '';
      const staleTier = m.freshnessTier ?? (isStale ? 'STALE_L1' : 'FRESH');
      const statusSlug = status.toLowerCase();
      const staleLabel =
        staleTier === 'STALE_L2'
          ? 'STALE-L2 失联'
          : staleTier === 'OFFLINE'
            ? 'OFFLINE'
            : staleTier === 'STALE_L1'
              ? 'STALE-L1 >60s'
              : STATUS_LABELS[status] ?? status;

      const dimmedByAlert = focusAlertsOnly && !aura.isAlert;
      const dimmedByProject =
        activeProjectId !== 'ALL' && m.currentProjectId !== activeProjectId;
      const dimmedClass = dimmedByAlert || dimmedByProject ? 'is-dimmed' : '';
      const memberTokenShare = budgetByMember[profile.id]?.sharePct ?? 0;

      return `
        <button type="button"
          class="workstation-node ${captainClass} ${selectedClass} ${staleClass} ${dimmedClass} ${aura.className} pulse-${aura.pulseMode} tier-${staleTier.toLowerCase()} status-${statusSlug}"
          data-action="select-member"
          data-member-id="${escapeHtml(profile.id)}"
          data-status="${escapeHtml(status)}"
          data-business-status="${escapeHtml(m.businessStatus ?? status)}"
          data-freshness-tier="${escapeHtml(staleTier)}"
          data-aura="${escapeHtml(aura.key)}"
          data-stale="${String(isStale)}"
          style="left:${profile.deskPos.x}%;top:${profile.deskPos.y}%;--aura-color:${aura.color};--aura-glow:${aura.glow};">
          <span class="workstation-aura-ring" aria-hidden="true"></span>
          <span class="status-bubble bubble-${statusSlug} ${animationActive ? 'bubble-animated' : 'bubble-static'}">
            ${aura.glyph} ${staleTier === 'STALE_L2' ? 'L2' : staleTier === 'OFFLINE' ? 'OFF' : getBubbleGlyph(status)}
          </span>
          <div class="desk-cluster">
            ${renderPixelAvatar(profile, status, animationActive)}
            <div class="iso-desk">
              <div class="desk-monitor ${status === 'WORKING' && animationActive ? 'monitor-active' : ''}"></div>
            </div>
          </div>
          <div class="desk-label">
            <strong>${escapeHtml(profile.name)}</strong>
            <span class="desk-status-tag">${escapeHtml(staleLabel)}</span>
          </div>
          <div class="workstation-quickread" role="tooltip">
            <div class="qr-head">
              <span class="qr-swatch" style="background:${aura.color}"></span>
              <strong>${escapeHtml(aura.label)}</strong>
              <span class="mono-dim">${m.staleAgeSec}s</span>
            </div>
            <div class="qr-summary">${escapeHtml(m.summary)}</div>
            <div class="qr-meta">Token占比 ${memberTokenShare}% · 来源 ${escapeHtml(m.lastEventSource)}</div>
          </div>
        </button>
      `;
    })
    .join('');

  const legendHtml = AURA_LEGEND.map(
    (item) => `
      <span class="aura-legend-item">
        <i class="aura-dot" style="background:${item.color};box-shadow:0 0 6px ${item.glow}"></i>
        <span>${item.glyph} ${item.label}</span>
      </span>
    `,
  ).join('');

  return `
    <section class="office-stage" aria-label="等距像素办公室主舞台">
      <div class="office-stage-header">
        <div>
          <span class="pill-live">真实事件驱动 · 工位速读色光 · 无假进度</span>
          <h2>AI 团队等距像素办公室（7 工位）</h2>
        </div>
        <div class="office-stage-controls">
          <button type="button"
            class="chip-btn ${focusAlertsOnly ? 'active' : ''}"
            data-action="toggle-focus-alerts"
            aria-pressed="${String(focusAlertsOnly)}">
            ${focusAlertsOnly ? '⚡ 仅看异常/待办（已开启）' : '⚡ 仅高亮异常/待办'}
          </button>
        </div>
      </div>
      <div class="aura-legend-strip" aria-label="工位速读色光图例">
        ${legendHtml}
      </div>
      <div class="iso-canvas">
        <div class="iso-floor-plane" aria-hidden="true">
          <div class="iso-grid-overlay"></div>
          <div class="iso-command-ring"></div>
        </div>
        ${desksHtml}
      </div>
    </section>
  `;
}

export function renderMemberInspector(member) {
  if (!member) return '';
  return `
    <aside class="inspector-card" aria-label="成员详情与状态来源">
      <div class="inspector-header">
        <div>
          <span class="badge-tier">${escapeHtml(member.profile.modelTier)}</span>
          <h3>${escapeHtml(member.profile.name)} · ${escapeHtml(member.profile.title)}</h3>
        </div>
        <button type="button" class="icon-btn" data-action="close-inspector" aria-label="关闭详情">✕</button>
      </div>
      <p class="muted-text">${escapeHtml(member.profile.roleSummary)}</p>
      <div class="inspector-grid">
        <div class="meta-box">
          <span class="meta-label">业务层状态 (Layer 1)</span>
          <strong>${escapeHtml(member.businessStatus ?? member.status)}${member.approvalOverdue ? ' · 待拍板超时' : ''}</strong>
        </div>
        <div class="meta-box">
          <span class="meta-label">新鲜度层级 (Layer 2)</span>
          <strong>${escapeHtml(member.freshnessLabel ?? (member.isStale ? 'STALE-L1' : 'FRESH'))}（${member.staleAgeSec}s）</strong>
        </div>
        <div class="meta-box">
          <span class="meta-label">动画引擎状态</span>
          <strong>${member.animationActive ? '运行中（仅真实 FRESH）' : '已停止（防虚假活跃）'}</strong>
        </div>
        <div class="meta-box">
          <span class="meta-label">状态来源通道</span>
          <strong>${escapeHtml(member.lastEventSource)}</strong>
        </div>
      </div>
      <div class="inspector-note">
        <div class="meta-label">最新事件摘要</div>
        <p>${escapeHtml(member.summary)}</p>
        <small class="mono-dim">${escapeHtml(member.lastEventNote)}</small>
      </div>
      <div class="inspector-actions btn-row">
        <button type="button" class="btn-secondary" data-action="send-heartbeat" data-member-id="${escapeHtml(member.profile.id)}">
          发送纯心跳 (agent.heartbeat 恢复 FRESH)
        </button>
        <button type="button" class="btn-secondary" data-action="send-working" data-member-id="${escapeHtml(member.profile.id)}">
          队长同步：切换为 WORKING
        </button>
      </div>
    </aside>
  `;
}
