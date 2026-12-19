import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROSTER_MAP, TEAM_ROSTER, VALID_MEMBER_IDS } from '../shared/roster.js';

export const CAPTAIN_MEMBER_ID = 'muse';
export const DEFAULT_SCOPES_CAPTAIN = Object.freeze(['mcp:read', 'mcp:write', 'mcp:sync_any', 'mcp:approve_request']);
export const DEFAULT_SCOPES_MEMBER = Object.freeze(['mcp:read', 'mcp:write_self', 'mcp:approve_request']);

function sha256Digest(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function generateMemberToken(memberId) {
  return `ats_${memberId}_${crypto.randomBytes(24).toString('hex')}`;
}

export function maskToken(token) {
  if (typeof token !== 'string' || token.length === 0) return null;
  if (token.length <= 12) return `${token.slice(0, 3)}••••${token.slice(-2)}`;
  return `${token.slice(0, 10)}••••••${token.slice(-4)}`;
}

function parseEnvTokenMap(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return {};
  const map = {};

  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('MCP_BEARER_TOKENS JSON must be an object mapping memberId -> token');
    }
    for (const [memberId, token] of Object.entries(parsed)) {
      if (!VALID_MEMBER_IDS.has(memberId)) {
        throw new Error(`Invalid memberId in MCP_BEARER_TOKENS: ${memberId}`);
      }
      if (typeof token === 'string' && token.trim()) {
        map[memberId] = token.trim();
      }
    }
    return map;
  }

  for (const entry of trimmed.split(',')) {
    const part = entry.trim();
    if (!part) continue;
    const sepIndex = part.indexOf(':');
    if (sepIndex <= 0) {
      throw new Error(`Invalid MCP_BEARER_TOKENS entry "${part}" (expected memberId:token)`);
    }
    const memberId = part.slice(0, sepIndex).trim();
    const token = part.slice(sepIndex + 1).trim();
    if (!VALID_MEMBER_IDS.has(memberId)) {
      throw new Error(`Invalid memberId in MCP_BEARER_TOKENS: ${memberId}`);
    }
    if (!token) {
      throw new Error(`Empty token for member "${memberId}" in MCP_BEARER_TOKENS`);
    }
    map[memberId] = token;
  }
  return map;
}

export function buildConnectorGuides(endpointUrl, memberId, token) {
  const profile = ROSTER_MAP[memberId];
  const memberName = profile?.name ?? memberId;
  const authHeader = `Bearer ${token}`;

  const mcpJsonObj = {
    mcpServers: {
      [`ai-team-space-${memberId}`]: {
        type: 'streamable-http',
        url: endpointUrl,
        headers: {
          Authorization: authHeader,
        },
      },
    },
  };

  const curlInitPayload = JSON.stringify({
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
    `  -d '${curlInitPayload}'`,
  ].join('\n');

  const originUrl = (() => {
    try {
      return new URL(endpointUrl).origin;
    } catch {
      return String(endpointUrl).replace(/\/mcp\/?$/, '');
    }
  })();

  return {
    geminiOAuth: {
      name: `AI Team Space (${memberName})`,
      endpointUrl,
      authType: 'oauth2',
      pkceMethod: 'S256',
      protectedResourceMetadata: `${originUrl}/.well-known/oauth-protected-resource`,
      authorizationServerMetadata: `${originUrl}/.well-known/oauth-authorization-server`,
      registrationEndpoint: `${originUrl}/oauth/register`,
      authorizationEndpoint: `${originUrl}/oauth/authorize`,
      tokenEndpoint: `${originUrl}/oauth/token`,
      revocationEndpoint: `${originUrl}/oauth/revoke`,
      steps: [
        `在 Gemini / 标准 MCP 客户端添加远程 MCP 服务器 URL：${endpointUrl}`,
        '客户端将自动读取 /.well-known/oauth-protected-resource 与 /.well-known/oauth-authorization-server，通过 DCR（/oauth/register）完成动态注册。',
        '浏览器打开 /oauth/authorize 后，选择目标成员身份并输入该成员 Bearer Token 或 MCP_OAUTH_APPROVAL_SECRET 完成授权。',
        '客户端使用授权码 + PKCE S256 在 /oauth/token 换取短期 Access Token 与可轮换 Refresh Token，后续自动续期。',
      ],
    },
    claudeWeb: {
      name: `AI Team Space (${memberName})`,
      url: endpointUrl,
      authType: 'custom_header',
      headerName: 'Authorization',
      headerValue: authHeader,
      steps: [
        '打开 Claude 网页端 → Settings（设置）→ Connectors（连接器）→ Add custom connector。',
        `名称填写：AI Team Space (${memberName})`,
        `Remote MCP server URL 填写：${endpointUrl}`,
        '认证方式选择 Bearer / Custom Request Header，添加请求头 Authorization，值为上方 Bearer Token。',
        '保存后即可在对话中启用工具：get_state / post_event / set_activity / request_approval / list_tasks。',
      ],
    },
    chatgptWeb: {
      name: `AI Team Space (${memberName})`,
      url: endpointUrl,
      authType: 'bearer',
      bearerToken: token,
      steps: [
        '打开 ChatGPT 网页端 → Settings（设置）→ Apps & Connectors → Create Connector。',
        `名称填写：AI Team Space (${memberName})，协议选择 Streamable HTTP。`,
        `MCP Server URL 填写：${endpointUrl}`,
        'Authentication 选择 Bearer Token（API Key），填入该成员专属 Token。',
        '保存并刷新工具列表，确认 5 个工具可用（注意 ChatGPT Free 严禁直写 Notion，仅可上报状态与读任务）。',
      ],
    },
    mcpJson: JSON.stringify(mcpJsonObj, null, 2),
    curlCommand,
  };
}

/**
 * Per-member Bearer Token authentication manager for the remote Streamable HTTP MCP server.
 * Supports explicit config via options/env or auto-provisioned persisted tokens (0600 mode).
 */
export class McpAuthManager {
  constructor(options = {}) {
    this.env = options.env ?? process.env;
    this.persistPath = options.persistPath ?? null;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onRevokeMember = options.onRevokeMember ?? null;
    this.oauthManager = options.oauthManager ?? null;

    this.tokensByMember = new Map();
    this.digestsByMember = new Map();
    this.telemetryByMember = new Map();

    for (const member of TEAM_ROSTER) {
      this.telemetryByMember.set(member.id, {
        callCount: 0,
        lastConnectedAt: null,
        lastToolCalled: null,
      });
    }

    this.initializeTokens(options.tokens);
  }

  initializeTokens(explicitTokens) {
    // 1. Explicit options.tokens restricts active set strictly to provided members
    if (explicitTokens && typeof explicitTokens === 'object') {
      for (const [memberId, token] of Object.entries(explicitTokens)) {
        if (!VALID_MEMBER_IDS.has(memberId)) {
          throw new Error(`Invalid memberId in tokens option: ${memberId}`);
        }
        if (typeof token === 'string' && token.trim()) {
          this.setMemberTokenInternal(memberId, token.trim());
        }
      }
      return;
    }

    // 2. Explicit env.MCP_BEARER_TOKENS restricts active set strictly to configured members
    if (this.env.MCP_BEARER_TOKENS && String(this.env.MCP_BEARER_TOKENS).trim()) {
      const parsed = parseEnvTokenMap(this.env.MCP_BEARER_TOKENS);
      for (const [memberId, token] of Object.entries(parsed)) {
        this.setMemberTokenInternal(memberId, token);
      }
      return;
    }

    // 3. Single captain fallback token restricts active set strictly to muse
    if (this.env.MCP_BEARER_TOKEN && String(this.env.MCP_BEARER_TOKEN).trim()) {
      this.setMemberTokenInternal(CAPTAIN_MEMBER_ID, String(this.env.MCP_BEARER_TOKEN).trim());
      return;
    }

    // 4. Load persisted auto-provisioned tokens if present
    let loaded = false;
    if (this.persistPath && fs.existsSync(this.persistPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8'));
        const map = parsed?.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : parsed;
        if (map && typeof map === 'object' && !Array.isArray(map)) {
          for (const [memberId, token] of Object.entries(map)) {
            if (VALID_MEMBER_IDS.has(memberId) && typeof token === 'string' && token.trim()) {
              this.setMemberTokenInternal(memberId, token.trim());
            }
          }
          loaded = true;
        }
      } catch {
        // Re-provision below if persisted file is unreadable
      }
    }

    // 5. Auto-provision strong tokens for any missing members (local/default mode)
    let createdAny = false;
    for (const member of TEAM_ROSTER) {
      if (!this.tokensByMember.has(member.id)) {
        this.setMemberTokenInternal(member.id, generateMemberToken(member.id));
        createdAny = true;
      }
    }
    if (!loaded || createdAny) {
      this.persistTokens();
    }
  }

  setMemberTokenInternal(memberId, token) {
    this.tokensByMember.set(memberId, token);
    this.digestsByMember.set(memberId, sha256Digest(token));
  }

  persistTokens() {
    if (!this.persistPath) return;
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    const tmp = `${this.persistPath}.tmp`;
    const payload = {
      version: 1,
      updatedAt: this.nowFn(),
      tokens: Object.fromEntries(this.tokensByMember.entries()),
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmp, this.persistPath);
    try {
      fs.chmodSync(this.persistPath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
  }

  attachOAuthManager(oauthManager) {
    this.oauthManager = oauthManager ?? null;
  }

  getAllowedScopesForMember(memberId) {
    return memberId === CAPTAIN_MEMBER_ID ? [...DEFAULT_SCOPES_CAPTAIN] : [...DEFAULT_SCOPES_MEMBER];
  }

  buildPrincipal(memberId, token, extra = {}) {
    const profile = ROSTER_MAP[memberId];
    const isCaptain = memberId === CAPTAIN_MEMBER_ID;
    return {
      memberId,
      memberName: profile?.name ?? memberId,
      role: isCaptain ? 'captain' : 'member',
      scopes: Array.isArray(extra.scopes) ? [...extra.scopes] : this.getAllowedScopesForMember(memberId),
      authMethod: extra.authMethod ?? 'bearer',
      ...(extra.clientId ? { clientId: extra.clientId } : {}),
      ...(extra.grantId ? { grantId: extra.grantId } : {}),
      ...(extra.resource ? { resource: extra.resource } : {}),
      tokenPreview: maskToken(token),
    };
  }

  verifyToken(rawToken) {
    if (typeof rawToken !== 'string') return null;
    const token = rawToken.trim();
    if (!token) return null;

    const candidateDigest = sha256Digest(token);
    let matchedMemberId = null;

    for (const [memberId, expectedDigest] of this.digestsByMember.entries()) {
      if (
        expectedDigest.length === candidateDigest.length &&
        crypto.timingSafeEqual(expectedDigest, candidateDigest)
      ) {
        matchedMemberId = memberId;
      }
    }

    if (!matchedMemberId) return null;
    return this.buildPrincipal(matchedMemberId, token);
  }

  buildWwwAuthenticate(resourceMetadataUrl, includeInvalidTokenError = true) {
    const parts = ['realm="ai-team-space-mcp"'];
    if (resourceMetadataUrl) {
      parts.push(`resource_metadata="${resourceMetadataUrl}"`);
    }
    if (includeInvalidTokenError) {
      parts.push('error="invalid_token"');
    }
    return `Bearer ${parts.join(', ')}`;
  }

  authenticateRequest(req, options = {}) {
    const resourceMetadataUrl = options.resourceMetadataUrl ?? null;
    const expectedResource = options.expectedResource ?? null;
    const header = req?.headers?.authorization ?? '';
    const match = typeof header === 'string' ? header.match(/^Bearer\s+(\S+)$/i) : null;
    if (!match) {
      return {
        ok: false,
        statusCode: 401,
        error: 'Unauthorized: valid Authorization: Bearer <token> header required',
        wwwAuthenticate: this.buildWwwAuthenticate(resourceMetadataUrl, !resourceMetadataUrl),
      };
    }

    const rawToken = match[1];
    let principal = this.verifyToken(rawToken);
    if (!principal && this.oauthManager && typeof this.oauthManager.verifyAccessToken === 'function') {
      principal = this.oauthManager.verifyAccessToken(rawToken, { expectedResource });
    }
    if (!principal) {
      return {
        ok: false,
        statusCode: 401,
        error: 'Unauthorized: invalid, expired, or revoked MCP Bearer/OAuth token',
        wwwAuthenticate: this.buildWwwAuthenticate(resourceMetadataUrl, true),
      };
    }

    return { ok: true, principal };
  }

  assertToolScope(principal, toolName) {
    if (!principal || !Array.isArray(principal.scopes)) return;
    const scopes = new Set(principal.scopes);
    let required = [];
    if (toolName === 'get_state' || toolName === 'list_tasks') {
      required = ['mcp:read'];
    } else if (toolName === 'post_event' || toolName === 'set_activity') {
      required = ['mcp:write', 'mcp:write_self'];
    } else if (toolName === 'request_approval') {
      required = ['mcp:approve_request', 'mcp:write'];
    }
    if (required.length > 0 && !required.some((scope) => scopes.has(scope))) {
      const err = new Error(
        `权限不足：当前令牌缺少调用 ${toolName} 所需的 scope（需具备其一：${required.join(' / ')}）`,
      );
      err.statusCode = 403;
      err.code = 'INSUFFICIENT_SCOPE';
      throw err;
    }
  }

  assertMemberAccess(principal, targetMemberId, fieldName = 'memberId') {
    if (!VALID_MEMBER_IDS.has(targetMemberId)) {
      const err = new Error(`Invalid ${fieldName}: ${targetMemberId}`);
      err.statusCode = 400;
      err.code = 'INVALID_MEMBER';
      throw err;
    }
    if (principal.role === 'captain') {
      return;
    }
    if (targetMemberId !== principal.memberId) {
      const err = new Error(
        `权限拦截：成员 ${principal.memberId} 不可冒用 ${targetMemberId} 身份（仅队长 Muse 可跨成员同步）`,
      );
      err.statusCode = 403;
      err.code = 'FORBIDDEN_IMPERSONATION';
      throw err;
    }
  }

  recordToolCall(memberId, toolName) {
    const current = this.telemetryByMember.get(memberId) ?? {
      callCount: 0,
      lastConnectedAt: null,
      lastToolCalled: null,
    };
    current.callCount += 1;
    current.lastConnectedAt = this.nowFn();
    current.lastToolCalled = String(toolName ?? '');
    this.telemetryByMember.set(memberId, current);
  }

  listConnectors(endpointUrl, sessionStatsByMember = {}) {
    return TEAM_ROSTER.map((member) => {
      const token = this.tokensByMember.get(member.id) ?? null;
      const telemetry = this.telemetryByMember.get(member.id) ?? {
        callCount: 0,
        lastConnectedAt: null,
        lastToolCalled: null,
      };
      return {
        memberId: member.id,
        name: member.name,
        title: member.title,
        modelTier: member.modelTier,
        role: member.id === CAPTAIN_MEMBER_ID ? 'captain' : 'member',
        configured: Boolean(token),
        tokenPreview: token ? maskToken(token) : null,
        endpointUrl,
        callCount: telemetry.callCount,
        lastConnectedAt: telemetry.lastConnectedAt,
        lastToolCalled: telemetry.lastToolCalled,
        activeSessions: Number(sessionStatsByMember[member.id] ?? 0),
      };
    });
  }

  revealMemberConnector(memberId, endpointUrl) {
    if (!VALID_MEMBER_IDS.has(memberId)) {
      const err = new Error(`Invalid memberId: ${memberId}`);
      err.statusCode = 400;
      throw err;
    }
    const token = this.tokensByMember.get(memberId);
    if (!token) {
      const err = new Error(`No MCP Bearer token configured for member: ${memberId}`);
      err.statusCode = 404;
      throw err;
    }
    const profile = ROSTER_MAP[memberId];
    return {
      memberId,
      name: profile?.name ?? memberId,
      role: memberId === CAPTAIN_MEMBER_ID ? 'captain' : 'member',
      token,
      tokenPreview: maskToken(token),
      authHeader: `Bearer ${token}`,
      endpointUrl,
      guides: buildConnectorGuides(endpointUrl, memberId, token),
    };
  }

  rotateMemberToken(memberId, endpointUrl) {
    if (!VALID_MEMBER_IDS.has(memberId)) {
      const err = new Error(`Invalid memberId: ${memberId}`);
      err.statusCode = 400;
      throw err;
    }
    const newToken = generateMemberToken(memberId);
    this.setMemberTokenInternal(memberId, newToken);
    this.persistTokens();
    if (typeof this.onRevokeMember === 'function') {
      this.onRevokeMember(memberId);
    }
    return {
      ...this.revealMemberConnector(memberId, endpointUrl),
      rotated: true,
    };
  }
}
