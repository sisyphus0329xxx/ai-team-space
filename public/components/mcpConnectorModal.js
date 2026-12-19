import { escapeHtml } from './office.js';

function resolveOrigin(endpointUrl) {
  try {
    return new URL(endpointUrl).origin;
  } catch {
    return String(endpointUrl ?? '').replace(/\/mcp\/?$/, '');
  }
}

function buildLiveGuides(endpointUrl, member, revealed) {
  const token = revealed?.token ?? '<请先点击上方“显示凭证”>';
  const authHeader = `Bearer ${token}`;
  const memberName = member?.name ?? member?.memberId ?? 'member';
  const memberId = member?.memberId ?? 'claude';
  const originUrl = resolveOrigin(endpointUrl);

  const oauthEndpoints = {
    protectedResourceMetadata: `${originUrl}/.well-known/oauth-protected-resource`,
    authorizationServerMetadata: `${originUrl}/.well-known/oauth-authorization-server`,
    registrationEndpoint: `${originUrl}/oauth/register`,
    authorizationEndpoint: `${originUrl}/oauth/authorize`,
    tokenEndpoint: `${originUrl}/oauth/token`,
    revocationEndpoint: `${originUrl}/oauth/revoke`,
  };

  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        [`ai-team-space-${memberId}`]: {
          type: 'streamable-http',
          url: endpointUrl,
          headers: { Authorization: authHeader },
        },
      },
    },
    null,
    2,
  );

  const curlInit = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: `${memberId}-web-check`, version: '1.0.0' },
    },
  });

  const curlCommand = [
    `curl -sS -X POST "${endpointUrl}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Accept: application/json, text/event-stream" \\`,
    `  -H "Authorization: ${authHeader}" \\`,
    `  -d '${curlInit}'`,
  ].join('\n');

  return { token, authHeader, memberName, originUrl, oauthEndpoints, mcpJson, curlCommand };
}

function renderOAuthGrantsSection(oauthData) {
  const clients = oauthData?.clients ?? [];
  const grants = oauthData?.grants ?? [];

  const grantRowsHtml =
    grants.length === 0
      ? '<tr><td colspan="4" class="small-note">暂无活跃 OAuth 授权（通过 Gemini 或点击上方“🔐 OAuth+PKCE 自检”后显示）</td></tr>'
      : grants
          .map(
            (g) => `
        <tr>
          <td><strong>${escapeHtml(g.clientName || g.clientId)}</strong><br/><span class="mono-dim">${escapeHtml(g.grantId)}</span></td>
          <td><span class="tag-blue">${escapeHtml(g.memberName || g.memberId)}</span></td>
          <td class="small-note"><code>${escapeHtml((g.scopes ?? []).join(' '))}</code></td>
          <td>
            <button type="button" class="btn-xs" data-action="mcp-revoke-oauth-grant" data-grant-id="${escapeHtml(g.grantId)}">
              吊销授权
            </button>
          </td>
        </tr>
      `,
          )
          .join('');

  return `
    <div class="mcp-oauth-summary">
      <div class="mcp-kv-row">
        <span class="meta-label">已注册 OAuth 客户端（<strong>${clients.length}</strong>）· 活跃授权（<strong>${grants.length}</strong>）</span>
      </div>
      <div class="mcp-table-wrap">
        <table class="mcp-tools-table mcp-grants-table">
          <thead>
            <tr><th>客户端 / Grant ID</th><th>绑定成员</th><th>授予 Scopes</th><th>操作</th></tr>
          </thead>
          <tbody>${grantRowsHtml}</tbody>
        </table>
      </div>
    </div>
  `;
}

export function renderMcpConnectorModal(mcpState) {
  if (!mcpState?.open) return '';

  const data = mcpState.data;
  if (!data) {
    return `
      <div class="modal-backdrop" data-action="close-mcp-modal" role="presentation">
        <section class="retro-modal mcp-modal" role="dialog" aria-modal="true" aria-label="远程 MCP 接入中心" data-stop-propagation="true">
          <header class="drawer-header">
            <div>
              <h3>远程 MCP 接入中心 · Streamable HTTP</h3>
              <span class="small-note">正在读取成员自定义连接器与 OAuth 2.1 元数据…</span>
            </div>
            <button type="button" class="icon-btn" data-action="close-mcp-modal" aria-label="关闭 MCP 接入弹窗">✕</button>
          </header>
          <div class="loading-box">${escapeHtml(mcpState.feedback ?? '正在加载 /api/mcp/connectors…')}</div>
        </section>
      </div>
    `;
  }

  const members = data.members ?? [];
  const selectedMember =
    members.find((m) => m.memberId === mcpState.selectedMemberId) ?? members[0] ?? null;
  const endpointUrl = (mcpState.customEndpoint || data.endpointUrl || `${window.location.origin}/mcp`).trim();
  const revealed = selectedMember ? mcpState.revealedByMember?.[selectedMember.memberId] : null;
  const guides = buildLiveGuides(endpointUrl, selectedMember, revealed);
  const platform = mcpState.platform ?? 'gemini';
  const copiedKey = mcpState.copiedKey;

  const memberTabsHtml = members
    .map((m) => {
      const isSelected = selectedMember && m.memberId === selectedMember.memberId;
      const roleLabel = m.role === 'captain' ? '队长全权' : '成员隔离';
      return `
        <button type="button"
          class="mcp-member-pill ${isSelected ? 'active' : ''}"
          data-action="mcp-select-member"
          data-member-id="${escapeHtml(m.memberId)}">
          <span class="mcp-member-name">${escapeHtml(m.name)}</span>
          <span class="mcp-member-meta">${escapeHtml(roleLabel)} · 调用 ${m.callCount ?? 0}${m.activeSessions > 0 ? ` · ${m.activeSessions}会话` : ''}</span>
        </button>
      `;
    })
    .join('');

  let platformBodyHtml = '';
  if (platform === 'gemini') {
    const ep = guides.oauthEndpoints;
    const rows = [
      ['Resource Metadata (RFC 9728)', 'oauth-prm', ep.protectedResourceMetadata],
      ['Auth Server Metadata (RFC 8414)', 'oauth-as', ep.authorizationServerMetadata],
      ['DCR 注册端点 (RFC 7591)', 'oauth-reg', ep.registrationEndpoint],
      ['Authorization 端点 (PKCE S256)', 'oauth-auth', ep.authorizationEndpoint],
      ['Token 端点 (Auth Code / Refresh)', 'oauth-tok', ep.tokenEndpoint],
      ['Revocation 端点 (RFC 7009)', 'oauth-rev', ep.revocationEndpoint],
    ];
    const gridHtml = rows
      .map(
        ([label, key, value]) => `
        <div class="mcp-oauth-row">
          <div>
            <div class="meta-label">${escapeHtml(label)}</div>
            <code class="mcp-oauth-url">${escapeHtml(value)}</code>
          </div>
          <button type="button" class="btn-xs" data-action="mcp-copy-text" data-copy-key="${escapeHtml(key)}" data-copy-value="${escapeHtml(value)}">
            ${copiedKey === key ? '✓ 已复制' : '复制'}
          </button>
        </div>
      `,
      )
      .join('');

    platformBodyHtml = `
      <div class="mcp-guide-panel">
        <ol class="mcp-steps">
          <li>在 <strong>Gemini</strong> 或任意支持 OAuth 2.1 的 MCP 客户端中添加远程 URL：<code>${escapeHtml(endpointUrl)}</code></li>
          <li>客户端收到 <code>401 WWW-Authenticate: Bearer resource_metadata=...</code> 后，会自动发现元数据并通过 <strong>DCR（/oauth/register）</strong> 动态注册客户端。</li>
          <li>浏览器打开 <code>/oauth/authorize</code> 授权页时，选择目标成员（如 <strong>${escapeHtml(guides.memberName)}</strong>），并输入该成员 <strong>Bearer Token</strong> 或服务端 <code>MCP_OAUTH_APPROVAL_SECRET</code>。</li>
          <li>客户端使用授权码 + <strong>PKCE S256</strong> 在 <code>/oauth/token</code> 换取短期 Access Token 与可轮换 Refresh Token，复用旧 Refresh Token 或重放授权码会立即吊销整条授权链。</li>
        </ol>
        <div class="mcp-oauth-grid">${gridHtml}</div>
        ${renderOAuthGrantsSection(data.oauth)}
      </div>
    `;
  } else if (platform === 'claude') {
    platformBodyHtml = `
      <div class="mcp-guide-panel">
        <ol class="mcp-steps">
          <li>打开 Claude 网页端 → <strong>Settings（设置）</strong> → <strong>Connectors（连接器）</strong> → <strong>Add custom connector</strong>。</li>
          <li>名称填写：<code>AI Team Space (${escapeHtml(guides.memberName)})</code></li>
          <li>Remote MCP server URL 填写：<code>${escapeHtml(endpointUrl)}</code></li>
          <li>认证方式选择 Bearer / Custom Header（向后兼容静态 Bearer），添加 <code>Authorization</code> 请求头并粘贴下方 <code>Bearer Token</code>。</li>
          <li>保存后启用工具，即可在对话里调用 5 个实时工具（非队长账号严禁冒用其他成员身份）。</li>
        </ol>
        <div class="mcp-kv-row">
          <span class="meta-label">Header 名称 / 值（Bearer 兼容）</span>
          <button type="button" class="btn-xs" data-action="mcp-copy-text" data-copy-key="claude-header" data-copy-value="${escapeHtml(guides.authHeader)}">
            ${copiedKey === 'claude-header' ? '✓ 已复制' : '复制 Authorization Header'}
          </button>
        </div>
        <pre class="mcp-code-block">Authorization: ${escapeHtml(guides.authHeader)}</pre>
      </div>
    `;
  } else if (platform === 'chatgpt') {
    platformBodyHtml = `
      <div class="mcp-guide-panel">
        <ol class="mcp-steps">
          <li>打开 ChatGPT 网页端 → <strong>Settings（设置）</strong> → <strong>Apps &amp; Connectors</strong> → <strong>Create Connector</strong>。</li>
          <li>协议选择 <strong>Streamable HTTP</strong>，名称填写：<code>AI Team Space (${escapeHtml(guides.memberName)})</code></li>
          <li>MCP Server URL 填写：<code>${escapeHtml(endpointUrl)}</code></li>
          <li>Authentication 选择 <strong>Bearer Token（API Key）</strong>（向后兼容），填入该成员专属 Token（不包含 <code>Bearer </code> 前缀）。</li>
          <li>保存并刷新工具清单，确认 5 个工具可用；按团队协议成员严禁直写 Notion。</li>
        </ol>
        <div class="mcp-kv-row">
          <span class="meta-label">Bearer Token（Bearer 兼容）</span>
          <button type="button" class="btn-xs" data-action="mcp-copy-text" data-copy-key="chatgpt-token" data-copy-value="${escapeHtml(guides.token)}">
            ${copiedKey === 'chatgpt-token' ? '✓ 已复制' : '复制 Token'}
          </button>
        </div>
        <pre class="mcp-code-block">${escapeHtml(guides.token)}</pre>
      </div>
    `;
  } else {
    platformBodyHtml = `
      <div class="mcp-guide-panel">
        <div class="mcp-kv-row">
          <span class="meta-label">标准 mcpServers JSON（Streamable HTTP · Bearer 兼容）</span>
          <button type="button" class="btn-xs" data-action="mcp-copy-text" data-copy-key="mcp-json" data-copy-value="${escapeHtml(guides.mcpJson)}">
            ${copiedKey === 'mcp-json' ? '✓ 已复制' : '复制 JSON'}
          </button>
        </div>
        <pre class="mcp-code-block">${escapeHtml(guides.mcpJson)}</pre>
        <div class="mcp-kv-row">
          <span class="meta-label">curl 握手验证命令</span>
          <button type="button" class="btn-xs" data-action="mcp-copy-text" data-copy-key="mcp-curl" data-copy-value="${escapeHtml(guides.curlCommand)}">
            ${copiedKey === 'mcp-curl' ? '✓ 已复制' : '复制 curl'}
          </button>
        </div>
        <pre class="mcp-code-block">${escapeHtml(guides.curlCommand)}</pre>
      </div>
    `;
  }

  const testResult = mcpState.testResult;
  const testResultHtml = testResult
    ? `
      <div class="mcp-test-result ${testResult.ok ? 'ok' : 'err'}" role="status">
        <strong>${testResult.ok ? `✓ ${escapeHtml(testResult.mode ?? 'Bearer')} 真实连通性自检通过` : '✕ 连通性自检失败'}</strong>
        ${
          testResult.ok
            ? `<div class="small-note">模式：<code>${escapeHtml(testResult.mode ?? 'Bearer')}</code> · 协议：<code>${escapeHtml(testResult.protocolVersion)}</code> · 会话：<code>${escapeHtml(testResult.sessionId)}</code> · 延迟：<strong>${testResult.latencyMs}ms</strong> · 成员数：<strong>${testResult.memberCount}</strong> · 工具 (${testResult.tools.length}/5)：<code>${escapeHtml(testResult.tools.join(', '))}</code></div>`
            : `<div class="small-note">${escapeHtml(testResult.error)}</div>`
        }
      </div>
    `
    : '';

  const toolsRowsHtml = (data.tools ?? [])
    .map(
      (t) => `
      <tr>
        <td><code>${escapeHtml(t.name)}</code></td>
        <td><span class="${t.readOnly ? 'tag-ok' : 'tag-blue'}">${t.readOnly ? '只读' : '写入'}</span></td>
        <td class="small-note">${escapeHtml(t.description)}</td>
      </tr>
    `,
    )
    .join('');

  return `
    <div class="modal-backdrop" data-action="close-mcp-modal" role="presentation">
      <section class="retro-modal mcp-modal" role="dialog" aria-modal="true" aria-label="远程 MCP 接入中心" data-stop-propagation="true">
        <header class="drawer-header">
          <div>
            <h3>远程 MCP 接入中心 · Streamable HTTP</h3>
            <span class="small-note">协议 <code>${escapeHtml(data.protocolVersion)}</code> · OAuth 2.1 (DCR + Auth Code + PKCE S256) · <code>Bearer</code> 兼容 · 零外部依赖</span>
          </div>
          <button type="button" class="icon-btn" data-action="close-mcp-modal" aria-label="关闭 MCP 接入弹窗">✕</button>
        </header>

        ${mcpState.feedback ? `<div class="feedback-banner" role="status">${escapeHtml(mcpState.feedback)}</div>` : ''}

        <div class="mcp-endpoint-row">
          <label class="meta-label" for="mcp-endpoint-input">远程 MCP Endpoint URL（可填入公网 HTTPS 代理地址实时更新下方配置）</label>
          <div class="mcp-input-group">
            <input id="mcp-endpoint-input" type="url" class="mcp-url-input" data-mcp-endpoint-input="true" value="${escapeHtml(endpointUrl)}" placeholder="https://your-space.example.com/mcp" />
            <button type="button" class="btn-secondary" data-action="mcp-copy-text" data-copy-key="endpoint-url" data-copy-value="${escapeHtml(endpointUrl)}">
              ${copiedKey === 'endpoint-url' ? '✓ 已复制 URL' : '复制 URL'}
            </button>
          </div>
        </div>

        <div>
          <span class="meta-label">选择成员连接器（7 成员独立身份 · 防冒用 · Scope 隔离）</span>
          <div class="mcp-member-tabs">${memberTabsHtml}</div>
        </div>

        ${
          selectedMember
            ? `
        <div class="mcp-cred-box">
          <div class="mcp-cred-head">
            <div>
              <strong>${escapeHtml(selectedMember.name)}</strong>
              <span class="${selectedMember.role === 'captain' ? 'tag-blue' : 'tag-muted'}">${selectedMember.role === 'captain' ? '队长（可跨成员同步）' : '成员（仅限本人写入）'}</span>
              <span class="mono-dim">${selectedMember.configured ? (revealed ? escapeHtml(revealed.tokenPreview) : escapeHtml(selectedMember.tokenPreview)) : '未配置 Token'}</span>
            </div>
            <div class="btn-row">
              <button type="button" class="btn-xs" data-action="mcp-reveal-token" data-member-id="${escapeHtml(selectedMember.memberId)}">
                ${revealed ? '已显示凭证' : '显示凭证'}
              </button>
              <button type="button" class="btn-xs" data-action="mcp-rotate-token" data-member-id="${escapeHtml(selectedMember.memberId)}">
                轮换 Token
              </button>
              <button type="button" class="btn-xs" data-action="mcp-copy-text" data-copy-key="header-top" data-copy-value="${escapeHtml(guides.authHeader)}" ${revealed ? '' : 'disabled'}>
                ${copiedKey === 'header-top' ? '✓ 已复制' : '复制 Bearer Header'}
              </button>
              <button type="button" class="btn-secondary" data-action="mcp-run-oauth-self-test" data-member-id="${escapeHtml(selectedMember.memberId)}" ${mcpState.testRunning ? 'disabled' : ''}>
                ${mcpState.testRunning ? '自检中…' : '🔐 OAuth+PKCE 自检'}
              </button>
              <button type="button" class="btn-primary" data-action="mcp-run-self-test" data-member-id="${escapeHtml(selectedMember.memberId)}" ${mcpState.testRunning ? 'disabled' : ''}>
                ${mcpState.testRunning ? '自检中…' : '⚡ 真实连通性自检'}
              </button>
            </div>
          </div>
          ${testResultHtml}
        </div>
        `
            : ''
        }

        <div>
          <div class="mcp-platform-tabs" role="tablist" aria-label="成员网页端接入指南">
            <button type="button" class="mcp-tab-btn ${platform === 'gemini' ? 'active' : ''}" data-action="mcp-select-platform" data-platform="gemini">Gemini / OAuth 2.1（推荐）</button>
            <button type="button" class="mcp-tab-btn ${platform === 'claude' ? 'active' : ''}" data-action="mcp-select-platform" data-platform="claude">Claude 网页端（Bearer 兼容）</button>
            <button type="button" class="mcp-tab-btn ${platform === 'chatgpt' ? 'active' : ''}" data-action="mcp-select-platform" data-platform="chatgpt">ChatGPT 网页端（Bearer 兼容）</button>
            <button type="button" class="mcp-tab-btn ${platform === 'generic' ? 'active' : ''}" data-action="mcp-select-platform" data-platform="generic">通用 MCP JSON / curl</button>
          </div>
          ${platformBodyHtml}
        </div>

        <div class="panel-card">
          <h4>MCP 工具能力矩阵（${(data.tools ?? []).length} 个真实工具）</h4>
          <div class="mcp-table-wrap">
            <table class="mcp-tools-table">
              <thead>
                <tr><th>工具名</th><th>权限</th><th>功能与约束</th></tr>
              </thead>
              <tbody>${toolsRowsHtml}</tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  `;
}
