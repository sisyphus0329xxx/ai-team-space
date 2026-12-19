import { escapeHtml } from './office.js';

export function renderTeamInternalPanel(snapshot, expanded, feedback, mcpSummary) {
  const handoffsHtml = snapshot.handoffs
    .map(
      (h) => `
      <div class="handoff-card">
        <div class="handoff-route">
          <span>${escapeHtml(h.fromMember)}</span> → <span>${escapeHtml(h.toMember)}</span>
          <span class="tag-ok">队长轻检: ${h.captainChecked ? '已通过' : '待检'}</span>
        </div>
        <p><strong>原始目标：</strong>${escapeHtml(h.originalGoal)}</p>
        <p><strong>已验证事实：</strong>${escapeHtml(h.verifiedFacts.join('；'))}</p>
        <p><strong>推断标记：</strong>${escapeHtml(h.inferences.join('；'))}</p>
        <p><strong>禁止事项：</strong>${escapeHtml(h.prohibitions.join('；'))}</p>
        <p><strong>回滚点：</strong><code>${escapeHtml(h.rollbackPoint)}</code></p>
      </div>
    `,
    )
    .join('');

  const digestHtml = snapshot.digest
    .slice(0, 3)
    .map(
      (d) => `
      <li>
        <span class="tag-muted">${escapeHtml(d.bucket)}</span>
        <div>
          <div>${escapeHtml(d.headline)}</div>
          <small class="mono-dim">来源: ${escapeHtml(d.source)} · ${new Date(d.timestamp).toLocaleTimeString()}</small>
        </div>
      </li>
    `,
    )
    .join('');

  const routinesHtml = snapshot.routines
    .map(
      (r) => `
      <div class="list-row">
        <div>
          <strong>${escapeHtml(r.name)}</strong> <span class="tag-muted">${escapeHtml(r.version)}</span>
          <div class="small-note">手动跑通 ${r.manualRuns}/3 次 · 复审：${escapeHtml(r.reviewCondition)}</div>
        </div>
        ${
          r.promoted
            ? '<span class="tag-ok">已固化</span>'
            : `<button type="button" class="btn-xs" data-action="promote-routine" data-routine-id="${escapeHtml(r.id)}">尝试晋升</button>`
        }
      </div>
    `,
    )
    .join('');

  const inboxHtml = snapshot.notionInbox
    .map(
      (item) => `
      <div class="list-row">
        <div>
          <strong>${escapeHtml(item.title)}</strong>
          <div class="small-note">署名: ${escapeHtml(item.authorId)} → ${escapeHtml(item.targetPage)}</div>
          <div class="small-note">${escapeHtml(item.excerpt)}</div>
        </div>
        ${
          item.status === 'COMMITTED'
            ? '<span class="tag-ok">Muse 已落库</span>'
            : `<button type="button" class="btn-xs" data-action="commit-inbox" data-inbox-id="${escapeHtml(item.id)}">Muse 单点落库</button>`
        }
      </div>
    `,
    )
    .join('');

  return `
    <section class="internal-fold">
      <button type="button" class="internal-fold-trigger" data-action="toggle-internal" aria-expanded="${String(expanded)}">
        <span class="fold-title">
          ${expanded ? '▾' : '▸'} 团队内部（幕后交接链 · 晨报限3 · Routine · Notion只读收件 · iPhone小组件）
        </span>
        <span class="fold-hint">${expanded ? '收起内部细节' : '默认折叠，主屏只看状态与拍板'}</span>
      </button>
      ${
        expanded
          ? `
        <div class="internal-grid">
          ${feedback ? `<div class="feedback-banner" role="status">${escapeHtml(feedback)}</div>` : ''}
          <div class="panel-card">
            <h4>成员直交链（8 字段标准交接包）</h4>
            ${handoffsHtml}
          </div>
          <div class="panel-card">
            <h4>晨报 Digest（仅增量 · 限 3 条）</h4>
            <ul class="compact-list">${digestHtml}</ul>
          </div>
          <div class="panel-card">
            <h4>Routine 固化（手动跑通 ≥3 次晋升）</h4>
            ${routinesHtml}
          </div>
          <div class="panel-card">
            <h4>Notion 只读收件箱（Muse 单点写入）</h4>
            ${inboxHtml}
          </div>
          <div class="panel-card">
            <h4>iPhone 小组件实时预览 (/api/widget)</h4>
            <div class="ios-widget-mock">
              <div class="ios-widget-top">
                <span>AI 团队空间</span>
                <span>${new Date(snapshot.widget.updatedAt).toLocaleTimeString()}</span>
              </div>
              <div class="ios-widget-metrics">
                <div><strong class="metric-amber">${snapshot.widget.pendingApprovals}</strong><span>待拍板</span></div>
                <div><strong class="metric-green">${snapshot.widget.activeMembers}</strong><span>工作中</span></div>
                <div><strong class="metric-dim">${snapshot.widget.staleMembers}</strong><span>STALE</span></div>
              </div>
              <div class="ios-widget-footer">最近交付：${escapeHtml(snapshot.widget.latestDelivery)}</div>
            </div>
          </div>
          <div class="panel-card">
            <h4>统一事件总线审计流（Schema v${escapeHtml(snapshot.eventBusMeta?.schemaVersion ?? '1.0')} · 共 ${snapshot.eventBusMeta?.totalEvents ?? 0} 条 / 幂等去重 ${snapshot.eventBusMeta?.deduplicatedCount ?? 0}）</h4>
            <ul class="compact-list">
              ${(snapshot.recentEvents ?? [])
                .slice(0, 6)
                .map(
                  (e) => `
                <li>
                  <span class="tag-blue">${escapeHtml(e.type)}</span>
                  <div>
                    <div>${escapeHtml(e.summary)}</div>
                    <small class="mono-dim">${escapeHtml(e.channel)} · actor:${escapeHtml(e.actor_id)} · idem:${escapeHtml(e.idempotency_key)}</small>
                  </div>
                </li>`,
                )
                .join('')}
            </ul>
          </div>
          <div class="panel-card">
            <h4>远程 MCP 服务器（Streamable HTTP · /mcp）</h4>
            <div class="small-note">协议：<code>${escapeHtml(mcpSummary?.protocolVersion ?? '2025-06-18')}</code> · 鉴权：<code>OAuth 2.1 (PKCE/DCR) + Bearer</code> · 活跃会话：<strong>${mcpSummary?.stats?.totalActiveSessions ?? 0}</strong> · OAuth 授权：<strong>${mcpSummary?.oauth?.stats?.activeGrants ?? 0}</strong></div>
            <div class="mcp-tools-mini">
              ${['get_state', 'post_event', 'set_activity', 'request_approval', 'list_tasks']
                .map((name) => `<span class="tag-blue">${escapeHtml(name)}</span>`)
                .join('')}
            </div>
            <div class="btn-row" style="margin-top:10px;">
              <button type="button" class="btn-primary" data-action="open-mcp-modal">打开成员网页端连接器向导</button>
            </div>
          </div>
        </div>`
          : ''
      }
    </section>
  `;
}
