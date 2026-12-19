import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROSTER_MAP, TEAM_ROSTER, VALID_MEMBER_IDS } from '../shared/roster.js';

export const SUPPORTED_OAUTH_SCOPES = Object.freeze([
  'mcp:read',
  'mcp:write',
  'mcp:write_self',
  'mcp:sync_any',
  'mcp:approve_request',
  'offline_access',
]);

const SUPPORTED_SCOPE_SET = new Set(SUPPORTED_OAUTH_SCOPES);
const ALLOWED_GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);
const ALLOWED_RESPONSE_TYPES = new Set(['code']);
const ALLOWED_TOKEN_AUTH_METHODS = new Set(['none', 'client_secret_post', 'client_secret_basic']);
const ALLOWED_APPLICATION_TYPES = new Set(['web', 'native']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const bufB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function timingSafeHexEqual(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  if (aHex.length !== bHex.length || aHex.length === 0) return false;
  return crypto.timingSafeEqual(Buffer.from(aHex, 'utf8'), Buffer.from(bHex, 'utf8'));
}

function parsePositiveInt(raw, fallback) {
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) return Math.floor(num);
  return fallback;
}

function parseCsvList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim().toLowerCase()).filter(Boolean);
  }
  const str = String(raw ?? '').trim();
  if (!str) return [];
  return str.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function inferMemberHint(clientName, explicitHint) {
  if (explicitHint && VALID_MEMBER_IDS.has(String(explicitHint))) {
    return String(explicitHint);
  }
  const lower = String(clientName ?? '').toLowerCase();
  for (const member of TEAM_ROSTER) {
    if (lower.includes(member.id)) return member.id;
  }
  return 'gemini';
}

function parseScopeList(rawScope) {
  if (rawScope === undefined || rawScope === null || String(rawScope).trim() === '') {
    return [];
  }
  return [...new Set(String(rawScope).trim().split(/\s+/).filter(Boolean))];
}

function appendQueryParams(targetUrl, params) {
  const parsed = new URL(targetUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      parsed.searchParams.set(key, String(value));
    }
  }
  return parsed.toString();
}

export function computeS256Challenge(verifier) {
  return crypto
    .createHash('sha256')
    .update(String(verifier), 'ascii')
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function normalizeResourceUri(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Resource URI must be a non-empty string');
  }
  const trimmed = raw.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid resource URI: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported resource URI scheme: ${parsed.protocol}`);
  }
  if (parsed.hash) {
    throw new Error('Resource URI must not contain a fragment');
  }
  parsed.protocol = parsed.protocol.toLowerCase();
  parsed.hostname = parsed.hostname.toLowerCase();
  let normalized = parsed.toString();
  if (normalized.endsWith('/') && parsed.pathname !== '/') {
    normalized = normalized.slice(0, -1);
  } else if (parsed.pathname === '/' && !parsed.search) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function validateRedirectUri(raw, allowedHosts = []) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'redirect_uri must be a non-empty string' };
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, error: `Invalid redirect_uri: ${raw}` };
  }
  if (parsed.hash) {
    return { ok: false, error: 'redirect_uri must not contain a fragment' };
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(hostname);

  if (parsed.protocol === 'http:') {
    if (!isLoopback) {
      return { ok: false, error: 'http:// redirect_uri is only allowed for loopback hosts (localhost, 127.0.0.1, [::1])' };
    }
    return { ok: true, uri: raw.trim() };
  }

  if (parsed.protocol === 'https:') {
    if (!isLoopback && Array.isArray(allowedHosts) && allowedHosts.length > 0) {
      if (!allowedHosts.includes(hostname)) {
        return { ok: false, error: `redirect_uri host "${hostname}" is not in allowed redirect hosts` };
      }
    }
    return { ok: true, uri: raw.trim() };
  }

  return { ok: false, error: `Unsupported redirect_uri scheme: ${parsed.protocol}` };
}

export function parseBasicClientAuth(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Basic\s+(\S+)$/i);
  if (!match) return { invalid: true };
  try {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep < 0) return { invalid: true };
    const clientId = decodeURIComponent(decoded.slice(0, sep));
    const clientSecret = decodeURIComponent(decoded.slice(sep + 1));
    if (!clientId) return { invalid: true };
    return { clientId, clientSecret };
  } catch {
    return { invalid: true };
  }
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderAuthorizePage(viewModel = {}) {
  if (viewModel.fatalError) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OAuth 授权请求无效 · AI Team Space</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { max-width: 480px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
    h1 { margin: 0 0 10px; font-size: 20px; color: #fca5a5; }
    p { margin: 0; line-height: 1.6; color: #cbd5e1; font-size: 14px; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 4px; color: #f8fafc; font-size: 12px; }
  </style>
</head>
<body>
  <main class="card" role="alert">
    <h1>OAuth 2.1 授权请求被拒绝</h1>
    <p>${escapeHtml(viewModel.fatalError)}</p>
    ${viewModel.errorCode ? `<p style="margin-top:12px;">错误码：<code>${escapeHtml(viewModel.errorCode)}</code></p>` : ''}
  </main>
</body>
</html>`;
  }

  const clientName = viewModel.client?.client_name || viewModel.client?.clientId || 'MCP Client';
  const redirectOrigin = (() => {
    try {
      return new URL(viewModel.pendingRequest?.redirectUri ?? '').origin;
    } catch {
      return viewModel.pendingRequest?.redirectUri ?? '';
    }
  })();
  const resource = viewModel.pendingRequest?.resource ?? '';
  const requestedScopes = viewModel.pendingRequest?.requestedScopes ?? [];
  const scopesDisplay = requestedScopes.length > 0 ? requestedScopes : ['mcp:read', 'mcp:write_self', 'mcp:approve_request'];
  const selectedMemberId = viewModel.selectedMemberId ?? viewModel.pendingRequest?.memberHint ?? 'gemini';

  const memberOptions = TEAM_ROSTER.map((member) => {
    const selected = member.id === selectedMemberId ? ' selected' : '';
    const roleLabel = member.isCaptain ? '队长全权' : '成员隔离';
    return `<option value="${escapeHtml(member.id)}"${selected}>${escapeHtml(member.name)} (${escapeHtml(member.id)} · ${escapeHtml(roleLabel)})</option>`;
  }).join('\n');

  const scopeBadges = scopesDisplay
    .map((scope) => `<span class="scope-pill">${escapeHtml(scope)}</span>`)
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>授权访问 AI Team Space MCP</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: radial-gradient(circle at top, #1e293b 0%, #0f172a 70%); color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { max-width: 520px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,.5); }
    .badge { display: inline-block; font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: #38bdf8; background: rgba(56,189,248,.12); border: 1px solid rgba(56,189,248,.35); padding: 3px 10px; border-radius: 999px; margin-bottom: 12px; }
    h1 { margin: 0 0 8px; font-size: 21px; }
    .subtitle { margin: 0 0 18px; color: #94a3b8; font-size: 13px; line-height: 1.5; }
    .meta { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 14px; margin-bottom: 18px; font-size: 13px; }
    .meta-row { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
    .meta-row:last-child { margin-bottom: 0; }
    .meta-label { color: #94a3b8; flex-shrink: 0; }
    .meta-value { color: #f8fafc; text-align: right; word-break: break-all; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; }
    .scopes { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
    .scope-pill { background: #1d4ed8; color: #eff6ff; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-family: ui-monospace, SFMono-Regular, monospace; }
    .error { background: rgba(239,68,68,.15); border: 1px solid rgba(248,113,113,.45); color: #fecaca; border-radius: 10px; padding: 10px 12px; margin-bottom: 16px; font-size: 13px; }
    label { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 6px; font-weight: 500; }
    select, input[type="password"] { width: 100%; background: #0f172a; color: #f8fafc; border: 1px solid #475569; border-radius: 8px; padding: 10px 12px; font-size: 14px; margin-bottom: 14px; }
    select:focus, input[type="password"]:focus { outline: none; border-color: #38bdf8; box-shadow: 0 0 0 3px rgba(56,189,248,.2); }
    .hint { font-size: 12px; color: #94a3b8; margin: -8px 0 18px; line-height: 1.5; }
    .actions { display: flex; gap: 10px; }
    button { flex: 1; padding: 11px 14px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; border: none; }
    .btn-approve { background: #0284c7; color: #fff; }
    .btn-approve:hover { background: #0369a1; }
    .btn-deny { background: #334155; color: #e2e8f0; }
    .btn-deny:hover { background: #475569; }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">OAuth 2.1 · PKCE S256</span>
    <h1>授权连接到 AI Team Space MCP</h1>
    <p class="subtitle">外部 MCP 客户端 <strong>${escapeHtml(clientName)}</strong> 请求代表你的一名团队成员访问远程 MCP 工具。</p>

    <div class="meta">
      <div class="meta-row">
        <span class="meta-label">客户端</span>
        <span class="meta-value">${escapeHtml(clientName)}</span>
      </div>
      <div class="meta-row">
        <span class="meta-label">回调地址</span>
        <span class="meta-value">${escapeHtml(redirectOrigin)}</span>
      </div>
      <div class="meta-row">
        <span class="meta-label">目标资源</span>
        <span class="meta-value">${escapeHtml(resource)}</span>
      </div>
      <div class="meta-row">
        <span class="meta-label">请求权限</span>
        <span class="scopes">${scopeBadges}</span>
      </div>
    </div>

    ${viewModel.error ? `<div class="error" role="alert">${escapeHtml(viewModel.error)}</div>` : ''}

    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="request_id" value="${escapeHtml(viewModel.pendingRequest?.requestId ?? '')}" />
      <input type="hidden" name="csrf_token" value="${escapeHtml(viewModel.pendingRequest?.csrfToken ?? '')}" />

      <label for="member_id">绑定成员身份</label>
      <select id="member_id" name="member_id">
        ${memberOptions}
      </select>

      <label for="credential">身份验证凭证</label>
      <input id="credential" name="credential" type="password" autocomplete="off" placeholder="输入成员 Bearer Token 或授权密钥" />
      <p class="hint">可输入所选成员的 Bearer Token、队长 Muse 的 Token，或服务端配置的 <code>MCP_OAUTH_APPROVAL_SECRET</code>。</p>

      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-deny">拒绝授权</button>
        <button type="submit" name="decision" value="approve" class="btn-approve">同意并授权</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

/**
 * Zero-dependency OAuth 2.1 Authorization Server for ai-team-space remote MCP.
 * Supports RFC 9728, RFC 8414, RFC 7591 DCR, Authorization Code + PKCE S256,
 * RFC 8707 Resource Indicators, RFC 9207 iss parameter, Refresh Token rotation
 * with reuse revocation, and RFC 7009 token revocation.
 */
export class McpOAuthManager {
  constructor(options = {}) {
    this.auth = options.auth;
    this.env = options.env ?? process.env;
    this.persistPath = options.persistPath ?? null;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onRevokeGrant = options.onRevokeGrant ?? null;

    this.accessTokenTtlSec = parsePositiveInt(
      options.accessTokenTtlSec ?? this.env.MCP_OAUTH_ACCESS_TOKEN_TTL_SEC,
      3600,
    );
    this.refreshTokenTtlSec = parsePositiveInt(
      options.refreshTokenTtlSec ?? this.env.MCP_OAUTH_REFRESH_TOKEN_TTL_SEC,
      2_592_000,
    );
    this.authCodeTtlSec = parsePositiveInt(options.authCodeTtlSec, 120);
    this.authRequestTtlSec = parsePositiveInt(options.authRequestTtlSec, 600);
    this.maxDynamicClients = parsePositiveInt(options.maxDynamicClients, 500);

    const rawRegToken = options.registrationToken ?? this.env.MCP_OAUTH_REGISTRATION_TOKEN;
    this.registrationToken = rawRegToken && String(rawRegToken).trim() ? String(rawRegToken).trim() : null;

    const rawApprovalSecret = options.approvalSecret ?? this.env.MCP_OAUTH_APPROVAL_SECRET;
    this.approvalSecret =
      rawApprovalSecret && String(rawApprovalSecret).trim() ? String(rawApprovalSecret).trim() : null;

    this.allowedRedirectHosts = parseCsvList(
      options.allowedRedirectHosts ?? this.env.MCP_OAUTH_ALLOWED_REDIRECT_HOSTS,
    );

    this.clients = new Map();
    this.pendingRequests = new Map();
    this.authCodesByHash = new Map();
    this.grants = new Map();
    this.accessTokensByHash = new Map();
    this.refreshTokensByHash = new Map();

    this.loadState();
    this.loadStaticClients(options.clients);
  }

  loadStaticClients(explicitClients) {
    let entries = [];
    if (Array.isArray(explicitClients)) {
      entries = explicitClients;
    } else if (this.env.MCP_OAUTH_CLIENTS && String(this.env.MCP_OAUTH_CLIENTS).trim()) {
      const parsed = JSON.parse(String(this.env.MCP_OAUTH_CLIENTS).trim());
      if (!Array.isArray(parsed)) {
        throw new Error('MCP_OAUTH_CLIENTS must be a JSON array');
      }
      entries = parsed;
    }

    for (const raw of entries) {
      if (!raw || typeof raw !== 'object' || !raw.client_id) continue;
      const clientId = String(raw.client_id).trim();
      const redirectUris = Array.isArray(raw.redirect_uris) ? raw.redirect_uris.map(String) : [];
      if (redirectUris.length === 0) continue;
      for (const uri of redirectUris) {
        const valid = validateRedirectUri(uri, this.allowedRedirectHosts);
        if (!valid.ok) {
          throw new Error(`Invalid redirect_uri in static client "${clientId}": ${valid.error}`);
        }
      }
      const authMethod = raw.token_endpoint_auth_method ?? (raw.client_secret ? 'client_secret_post' : 'none');
      if (!ALLOWED_TOKEN_AUTH_METHODS.has(authMethod)) {
        throw new Error(`Invalid token_endpoint_auth_method in static client "${clientId}": ${authMethod}`);
      }
      const secretHash = raw.client_secret_hash
        ? String(raw.client_secret_hash)
        : raw.client_secret
          ? sha256Hex(String(raw.client_secret))
          : null;
      this.clients.set(clientId, {
        clientId,
        clientSecretHash: secretHash,
        client_name: raw.client_name ? String(raw.client_name) : clientId,
        redirect_uris: redirectUris,
        grant_types: Array.isArray(raw.grant_types) ? raw.grant_types.map(String) : ['authorization_code', 'refresh_token'],
        response_types: Array.isArray(raw.response_types) ? raw.response_types.map(String) : ['code'],
        token_endpoint_auth_method: authMethod,
        application_type: raw.application_type ? String(raw.application_type) : 'web',
        scope: raw.scope ? String(raw.scope) : undefined,
        client_id_issued_at: Math.floor(this.nowFn() / 1000),
        client_secret_expires_at: 0,
        dynamic: false,
      });
    }
  }

  loadState() {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8'));
      const now = this.nowFn();
      if (Array.isArray(parsed.clients)) {
        for (const client of parsed.clients) {
          if (client?.clientId) {
            this.clients.set(client.clientId, client);
          }
        }
      }
      if (Array.isArray(parsed.grants)) {
        for (const grant of parsed.grants) {
          if (grant?.grantId) {
            this.grants.set(grant.grantId, grant);
          }
        }
      }
      if (Array.isArray(parsed.accessTokens)) {
        for (const entry of parsed.accessTokens) {
          if (entry?.hash && !entry.revoked && entry.expiresAt > now) {
            this.accessTokensByHash.set(entry.hash, entry);
          }
        }
      }
      if (Array.isArray(parsed.refreshTokens)) {
        for (const entry of parsed.refreshTokens) {
          if (entry?.hash && !entry.revoked && entry.expiresAt > now) {
            this.refreshTokensByHash.set(entry.hash, entry);
          }
        }
      }
    } catch {
      // Ignore unreadable state file; start fresh in memory
    }
  }

  persistState() {
    if (!this.persistPath) return;
    this.pruneExpired();
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    const tmp = `${this.persistPath}.tmp`;
    const payload = {
      version: 1,
      updatedAt: this.nowFn(),
      clients: [...this.clients.values()].filter((c) => c.dynamic !== false),
      grants: [...this.grants.values()],
      accessTokens: [...this.accessTokensByHash.values()],
      refreshTokens: [...this.refreshTokensByHash.values()],
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmp, this.persistPath);
    try {
      fs.chmodSync(this.persistPath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
  }

  pruneExpired() {
    const now = this.nowFn();
    for (const [id, req] of this.pendingRequests.entries()) {
      if (req.expiresAt <= now) this.pendingRequests.delete(id);
    }
    for (const [hash, code] of this.authCodesByHash.entries()) {
      if (code.expiresAt <= now) this.authCodesByHash.delete(hash);
    }
    for (const [hash, at] of this.accessTokensByHash.entries()) {
      if (at.expiresAt <= now || at.revoked) this.accessTokensByHash.delete(hash);
    }
    for (const [hash, rt] of this.refreshTokensByHash.entries()) {
      if (rt.expiresAt <= now) this.refreshTokensByHash.delete(hash);
    }
  }

  getProtectedResourceMetadata(baseUrl) {
    const normalizedBase = String(baseUrl).replace(/\/+$/, '');
    return {
      resource: `${normalizedBase}/mcp`,
      authorization_servers: [normalizedBase],
      bearer_methods_supported: ['header'],
      scopes_supported: [...SUPPORTED_OAUTH_SCOPES],
      resource_name: 'AI Team Space MCP',
    };
  }

  getAuthorizationServerMetadata(baseUrl) {
    const normalizedBase = String(baseUrl).replace(/\/+$/, '');
    return {
      issuer: normalizedBase,
      authorization_endpoint: `${normalizedBase}/oauth/authorize`,
      token_endpoint: `${normalizedBase}/oauth/token`,
      registration_endpoint: `${normalizedBase}/oauth/register`,
      revocation_endpoint: `${normalizedBase}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: [...SUPPORTED_OAUTH_SCOPES],
      authorization_response_iss_parameter_supported: true,
    };
  }

  isResourceAccepted(candidate, baseUrl) {
    if (!candidate) return true;
    try {
      const normalizedCandidate = normalizeResourceUri(candidate);
      const normalizedBase = normalizeResourceUri(baseUrl);
      const normalizedMcp = normalizeResourceUri(`${normalizedBase}/mcp`);
      return normalizedCandidate === normalizedMcp || normalizedCandidate === normalizedBase;
    } catch {
      return false;
    }
  }

  isMatchingResource(tokenResource, expectedResource) {
    if (!expectedResource) return true;
    try {
      const normToken = normalizeResourceUri(tokenResource);
      const normExpected = normalizeResourceUri(expectedResource);
      if (normToken === normExpected) return true;
      const stripMcp = (uri) => (uri.endsWith('/mcp') ? uri.slice(0, -4) : uri);
      return stripMcp(normToken) === stripMcp(normExpected);
    } catch {
      return false;
    }
  }

  registerClient(body = {}, { authorizationHeader } = {}) {
    this.pruneExpired();

    if (this.registrationToken) {
      const match =
        typeof authorizationHeader === 'string'
          ? authorizationHeader.match(/^Bearer\s+(\S+)$/i)
          : null;
      if (!match || !timingSafeStringEqual(match[1], this.registrationToken)) {
        return {
          statusCode: 401,
          body: {
            error: 'invalid_token',
            error_description: 'Valid initial access token required for dynamic client registration',
          },
          wwwAuthenticate: 'Bearer realm="ai-team-space-oauth", error="invalid_token"',
        };
      }
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return {
        statusCode: 400,
        body: { error: 'invalid_client_metadata', error_description: 'Request body must be a JSON object' },
      };
    }

    if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
      return {
        statusCode: 400,
        body: { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array' },
      };
    }

    const validatedRedirectUris = [];
    for (const uri of body.redirect_uris) {
      const result = validateRedirectUri(uri, this.allowedRedirectHosts);
      if (!result.ok) {
        return {
          statusCode: 400,
          body: { error: 'invalid_redirect_uri', error_description: result.error },
        };
      }
      validatedRedirectUris.push(result.uri);
    }

    const grantTypes =
      body.grant_types !== undefined ? body.grant_types : ['authorization_code', 'refresh_token'];
    if (!Array.isArray(grantTypes) || grantTypes.length === 0 || grantTypes.some((g) => !ALLOWED_GRANT_TYPES.has(g))) {
      return {
        statusCode: 400,
        body: { error: 'invalid_client_metadata', error_description: 'Unsupported grant_types' },
      };
    }

    const responseTypes = body.response_types !== undefined ? body.response_types : ['code'];
    if (
      !Array.isArray(responseTypes) ||
      responseTypes.length === 0 ||
      responseTypes.some((r) => !ALLOWED_RESPONSE_TYPES.has(r))
    ) {
      return {
        statusCode: 400,
        body: { error: 'invalid_client_metadata', error_description: 'Unsupported response_types' },
      };
    }

    const authMethod =
      body.token_endpoint_auth_method !== undefined ? String(body.token_endpoint_auth_method) : 'none';
    if (!ALLOWED_TOKEN_AUTH_METHODS.has(authMethod)) {
      return {
        statusCode: 400,
        body: {
          error: 'invalid_client_metadata',
          error_description: `Unsupported token_endpoint_auth_method: ${authMethod}`,
        },
      };
    }

    const applicationType = body.application_type !== undefined ? String(body.application_type) : 'web';
    if (!ALLOWED_APPLICATION_TYPES.has(applicationType)) {
      return {
        statusCode: 400,
        body: {
          error: 'invalid_client_metadata',
          error_description: `Unsupported application_type: ${applicationType}`,
        },
      };
    }

    const dynamicClients = [...this.clients.values()].filter((c) => c.dynamic !== false);
    if (dynamicClients.length >= this.maxDynamicClients) {
      const oldest = dynamicClients.sort((a, b) => a.client_id_issued_at - b.client_id_issued_at)[0];
      if (oldest) {
        this.clients.delete(oldest.clientId);
      }
    }

    const clientId = `mcp_client_${crypto.randomBytes(16).toString('hex')}`;
    const issuedAt = Math.floor(this.nowFn() / 1000);
    const plainSecret = authMethod !== 'none' ? `mcp_secret_${crypto.randomBytes(24).toString('hex')}` : null;
    const clientName = body.client_name ? String(body.client_name).trim().slice(0, 120) : 'MCP Client';

    const record = {
      clientId,
      clientSecretHash: plainSecret ? sha256Hex(plainSecret) : null,
      client_name: clientName,
      redirect_uris: [...new Set(validatedRedirectUris)],
      grant_types: [...new Set(grantTypes)],
      response_types: [...new Set(responseTypes)],
      token_endpoint_auth_method: authMethod,
      application_type: applicationType,
      scope: typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : undefined,
      client_id_issued_at: issuedAt,
      client_secret_expires_at: 0,
      dynamic: true,
    };

    this.clients.set(clientId, record);
    this.persistState();

    const responseBody = {
      client_id: record.clientId,
      ...(plainSecret ? { client_secret: plainSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: record.client_id_issued_at,
      client_name: record.client_name,
      redirect_uris: record.redirect_uris,
      grant_types: record.grant_types,
      response_types: record.response_types,
      token_endpoint_auth_method: record.token_endpoint_auth_method,
      application_type: record.application_type,
      ...(record.scope ? { scope: record.scope } : {}),
    };

    return { statusCode: 201, body: responseBody };
  }

  prepareAuthorization(queryParams, baseUrl) {
    this.pruneExpired();
    const get = (key) => {
      if (queryParams instanceof URLSearchParams) return queryParams.get(key) ?? '';
      return String(queryParams?.[key] ?? '');
    };

    const normalizedBase = String(baseUrl).replace(/\/+$/, '');
    const canonicalResource = `${normalizedBase}/mcp`;

    const clientId = get('client_id').trim();
    const redirectUri = get('redirect_uri').trim();
    const client = clientId ? this.clients.get(clientId) : null;

    if (!client) {
      return {
        ok: false,
        redirect: false,
        statusCode: 400,
        error: 'invalid_request',
        errorDescription: 'Unknown or missing client_id. Register via /oauth/register first.',
      };
    }

    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      return {
        ok: false,
        redirect: false,
        statusCode: 400,
        error: 'invalid_request',
        errorDescription: 'redirect_uri does not exactly match any registered URI for this client.',
      };
    }

    const state = get('state');
    const redirectError = (error, errorDescription) => ({
      ok: false,
      redirect: true,
      redirectUrl: appendQueryParams(redirectUri, {
        error,
        error_description: errorDescription,
        state: state || undefined,
        iss: normalizedBase,
      }),
    });

    const responseType = get('response_type').trim();
    if (responseType !== 'code') {
      return redirectError('unsupported_response_type', 'Only response_type=code is supported');
    }

    const codeChallenge = get('code_challenge').trim();
    const codeChallengeMethod = get('code_challenge_method').trim();
    if (!codeChallenge || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
      return redirectError('invalid_request', 'Valid PKCE code_challenge is required');
    }
    if (codeChallengeMethod !== 'S256') {
      return redirectError('invalid_request', 'PKCE code_challenge_method must be S256');
    }

    const rawResource = get('resource').trim();
    if (rawResource && !this.isResourceAccepted(rawResource, normalizedBase)) {
      return redirectError('invalid_target', `Unsupported resource parameter: ${rawResource}`);
    }

    const rawScope = get('scope');
    const requestedScopes = parseScopeList(rawScope);
    const invalidScopes = requestedScopes.filter((s) => !SUPPORTED_SCOPE_SET.has(s));
    if (invalidScopes.length > 0) {
      return redirectError('invalid_scope', `Unsupported scope(s): ${invalidScopes.join(' ')}`);
    }

    const now = this.nowFn();
    const pendingRequest = {
      requestId: `req_${crypto.randomBytes(16).toString('hex')}`,
      csrfToken: crypto.randomBytes(24).toString('base64url'),
      clientId: client.clientId,
      redirectUri,
      state: state || '',
      requestedScopes,
      codeChallenge,
      codeChallengeMethod: 'S256',
      resource: canonicalResource,
      memberHint: inferMemberHint(client.client_name, get('member_hint').trim()),
      issuer: normalizedBase,
      createdAt: now,
      expiresAt: now + this.authRequestTtlSec * 1000,
    };

    this.pendingRequests.set(pendingRequest.requestId, pendingRequest);
    return { ok: true, pendingRequest, client };
  }

  completeAuthorization({
    requestId,
    csrfToken,
    cookieCsrfToken,
    decision,
    memberId,
    credential,
  } = {}) {
    this.pruneExpired();

    const pendingRequest = requestId ? this.pendingRequests.get(String(requestId)) : null;
    if (!pendingRequest) {
      return {
        ok: false,
        redirect: false,
        statusCode: 400,
        error: 'invalid_request',
        errorDescription: 'Authorization request expired or not found.',
      };
    }

    if (
      !csrfToken ||
      !cookieCsrfToken ||
      !timingSafeStringEqual(String(csrfToken), String(cookieCsrfToken)) ||
      !timingSafeStringEqual(String(csrfToken), pendingRequest.csrfToken)
    ) {
      return {
        ok: false,
        redirect: false,
        statusCode: 400,
        error: 'invalid_request',
        errorDescription: 'CSRF verification failed for authorization consent.',
      };
    }

    const client = this.clients.get(pendingRequest.clientId);
    if (decision === 'deny') {
      this.pendingRequests.delete(pendingRequest.requestId);
      return {
        ok: true,
        denied: true,
        redirectUrl: appendQueryParams(pendingRequest.redirectUri, {
          error: 'access_denied',
          error_description: 'The user denied the authorization request.',
          state: pendingRequest.state || undefined,
          iss: pendingRequest.issuer,
        }),
      };
    }

    const targetMemberId = String(memberId ?? '').trim();
    if (!VALID_MEMBER_IDS.has(targetMemberId)) {
      return {
        ok: false,
        retryable: true,
        statusCode: 400,
        error: `无效的成员身份：${targetMemberId || '(空)'}`,
        pendingRequest,
        client,
        selectedMemberId: pendingRequest.memberHint,
      };
    }

    const rawCredential = String(credential ?? '').trim();
    let authorized = false;
    if (rawCredential) {
      if (this.approvalSecret && timingSafeStringEqual(rawCredential, this.approvalSecret)) {
        authorized = true;
      } else if (this.auth && typeof this.auth.verifyToken === 'function') {
        const verified = this.auth.verifyToken(rawCredential);
        if (verified && (verified.role === 'captain' || verified.memberId === targetMemberId)) {
          authorized = true;
        }
      }
    }

    if (!authorized) {
      return {
        ok: false,
        retryable: true,
        statusCode: 401,
        error: '凭证无效或无权授权该成员身份（请填写该成员 Bearer Token、队长 Token 或授权密钥）',
        pendingRequest,
        client,
        selectedMemberId: targetMemberId,
      };
    }

    const allowedMemberScopes = this.auth?.getAllowedScopesForMember
      ? this.auth.getAllowedScopesForMember(targetMemberId)
      : ['mcp:read', 'mcp:write_self', 'mcp:approve_request'];
    const requestedMcpScopes = pendingRequest.requestedScopes.filter((s) => s.startsWith('mcp:'));
    const wantsOffline = pendingRequest.requestedScopes.includes('offline_access');

    let grantedMcpScopes;
    if (requestedMcpScopes.length === 0) {
      grantedMcpScopes = [...allowedMemberScopes];
    } else {
      grantedMcpScopes = requestedMcpScopes.filter((s) => allowedMemberScopes.includes(s));
      if (grantedMcpScopes.length === 0) {
        this.pendingRequests.delete(pendingRequest.requestId);
        return {
          ok: true,
          denied: true,
          redirectUrl: appendQueryParams(pendingRequest.redirectUri, {
            error: 'invalid_scope',
            error_description: 'None of the requested MCP scopes are permitted for the selected member.',
            state: pendingRequest.state || undefined,
            iss: pendingRequest.issuer,
          }),
        };
      }
    }

    const grantedScopes = wantsOffline ? [...grantedMcpScopes, 'offline_access'] : grantedMcpScopes;

    this.pendingRequests.delete(pendingRequest.requestId);
    const now = this.nowFn();
    const code = `atso_code_${crypto.randomBytes(24).toString('hex')}`;
    const codeHash = sha256Hex(code);
    const grantId = `grant_${crypto.randomBytes(12).toString('hex')}`;

    this.authCodesByHash.set(codeHash, {
      hash: codeHash,
      grantId,
      clientId: pendingRequest.clientId,
      memberId: targetMemberId,
      redirectUri: pendingRequest.redirectUri,
      codeChallenge: pendingRequest.codeChallenge,
      codeChallengeMethod: 'S256',
      resource: pendingRequest.resource,
      scopes: grantedScopes,
      used: false,
      createdAt: now,
      expiresAt: now + this.authCodeTtlSec * 1000,
    });

    const redirectUrl = appendQueryParams(pendingRequest.redirectUri, {
      code,
      state: pendingRequest.state || undefined,
      iss: pendingRequest.issuer,
    });

    return { ok: true, code, state: pendingRequest.state || undefined, iss: pendingRequest.issuer, redirectUrl };
  }

  authenticateClient(params = {}, authorizationHeader, { allowMissingForRevoke = false } = {}) {
    const basic = parseBasicClientAuth(authorizationHeader);
    if (basic?.invalid) {
      return {
        ok: false,
        statusCode: 401,
        error: 'invalid_client',
        errorDescription: 'Malformed Authorization Basic header',
        wwwAuthenticate: 'Basic realm="ai-team-space-oauth"',
      };
    }

    const bodyClientId = params.client_id ? String(params.client_id).trim() : '';
    const bodyClientSecret = params.client_secret !== undefined ? String(params.client_secret) : '';

    if (basic && bodyClientId && basic.clientId !== bodyClientId) {
      return {
        ok: false,
        statusCode: 400,
        error: 'invalid_request',
        errorDescription: 'Conflicting client_id in Authorization header and request body',
      };
    }

    const clientId = basic?.clientId || bodyClientId;
    if (!clientId) {
      if (allowMissingForRevoke) {
        return { ok: true, client: null };
      }
      return {
        ok: false,
        statusCode: 400,
        error: 'invalid_client',
        errorDescription: 'Missing client_id',
      };
    }

    const client = this.clients.get(clientId);
    if (!client) {
      return {
        ok: false,
        statusCode: basic ? 401 : 400,
        error: 'invalid_client',
        errorDescription: 'Unknown client_id',
        ...(basic ? { wwwAuthenticate: 'Basic realm="ai-team-space-oauth"' } : {}),
      };
    }

    const method = client.token_endpoint_auth_method ?? 'none';
    if (method === 'none') {
      return { ok: true, client };
    }

    if (method === 'client_secret_basic') {
      if (!basic || !client.clientSecretHash || !timingSafeHexEqual(sha256Hex(basic.clientSecret), client.clientSecretHash)) {
        return {
          ok: false,
          statusCode: 401,
          error: 'invalid_client',
          errorDescription: 'Invalid client credentials (HTTP Basic required)',
          wwwAuthenticate: 'Basic realm="ai-team-space-oauth"',
        };
      }
      return { ok: true, client };
    }

    if (method === 'client_secret_post') {
      if (!bodyClientSecret || !client.clientSecretHash || !timingSafeHexEqual(sha256Hex(bodyClientSecret), client.clientSecretHash)) {
        return {
          ok: false,
          statusCode: 401,
          error: 'invalid_client',
          errorDescription: 'Invalid client credentials (client_secret_post required)',
        };
      }
      return { ok: true, client };
    }

    return {
      ok: false,
      statusCode: 400,
      error: 'invalid_client',
      errorDescription: `Unsupported token_endpoint_auth_method: ${method}`,
    };
  }

  mintTokenPair(grant) {
    const now = this.nowFn();
    const accessToken = `atso_at_${crypto.randomBytes(32).toString('hex')}`;
    const refreshToken = `atso_rt_${crypto.randomBytes(32).toString('hex')}`;

    const accessHash = sha256Hex(accessToken);
    const refreshHash = sha256Hex(refreshToken);

    this.accessTokensByHash.set(accessHash, {
      hash: accessHash,
      grantId: grant.grantId,
      clientId: grant.clientId,
      memberId: grant.memberId,
      resource: grant.resource,
      scopes: [...grant.scopes],
      createdAt: now,
      expiresAt: now + this.accessTokenTtlSec * 1000,
      revoked: false,
    });

    this.refreshTokensByHash.set(refreshHash, {
      hash: refreshHash,
      grantId: grant.grantId,
      clientId: grant.clientId,
      memberId: grant.memberId,
      resource: grant.resource,
      scopes: [...grant.scopes],
      createdAt: now,
      expiresAt: now + this.refreshTokenTtlSec * 1000,
      rotated: false,
      revoked: false,
    });

    grant.lastUsedAt = now;
    this.persistState();

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.accessTokenTtlSec,
      refresh_token: refreshToken,
      scope: grant.scopes.join(' '),
    };
  }

  exchangeToken(params = {}, { authorizationHeader } = {}) {
    this.pruneExpired();

    const authResult = this.authenticateClient(params, authorizationHeader);
    if (!authResult.ok) {
      return {
        statusCode: authResult.statusCode,
        body: {
          error: authResult.error,
          error_description: authResult.errorDescription,
        },
        ...(authResult.wwwAuthenticate ? { wwwAuthenticate: authResult.wwwAuthenticate } : {}),
      };
    }

    const { client } = authResult;
    const grantType = String(params.grant_type ?? '').trim();

    if (grantType === 'authorization_code') {
      const code = String(params.code ?? '').trim();
      const redirectUri = String(params.redirect_uri ?? '').trim();
      const codeVerifier = String(params.code_verifier ?? '').trim();
      const resource = params.resource ? String(params.resource).trim() : '';

      if (!code || !redirectUri || !codeVerifier) {
        return {
          statusCode: 400,
          body: {
            error: 'invalid_request',
            error_description: 'code, redirect_uri, and code_verifier are required',
          },
        };
      }

      const codeHash = sha256Hex(code);
      const record = this.authCodesByHash.get(codeHash);
      if (!record || record.expiresAt <= this.nowFn()) {
        return {
          statusCode: 400,
          body: { error: 'invalid_grant', error_description: 'Invalid or expired authorization code' },
        };
      }

      if (record.used) {
        this.revokeGrant(record.grantId);
        return {
          statusCode: 400,
          body: {
            error: 'invalid_grant',
            error_description: 'Authorization code already used; associated grant revoked',
          },
        };
      }

      if (record.clientId !== client.clientId || record.redirectUri !== redirectUri) {
        return {
          statusCode: 400,
          body: { error: 'invalid_grant', error_description: 'Authorization code client or redirect_uri mismatch' },
        };
      }

      if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
        return {
          statusCode: 400,
          body: { error: 'invalid_grant', error_description: 'Malformed PKCE code_verifier' },
        };
      }

      const computedChallenge = computeS256Challenge(codeVerifier);
      if (!timingSafeStringEqual(computedChallenge, record.codeChallenge)) {
        return {
          statusCode: 400,
          body: { error: 'invalid_grant', error_description: 'PKCE code_verifier validation failed' },
        };
      }

      if (resource && !this.isMatchingResource(record.resource, resource)) {
        return {
          statusCode: 400,
          body: { error: 'invalid_target', error_description: 'Token resource does not match authorized resource' },
        };
      }

      record.used = true;
      const now = this.nowFn();
      const grant = {
        grantId: record.grantId,
        clientId: client.clientId,
        clientName: client.client_name,
        memberId: record.memberId,
        resource: record.resource,
        scopes: [...record.scopes],
        createdAt: now,
        lastUsedAt: now,
        revoked: false,
      };
      this.grants.set(grant.grantId, grant);
      return { statusCode: 200, body: this.mintTokenPair(grant) };
    }

    if (grantType === 'refresh_token') {
      const rawRefresh = String(params.refresh_token ?? '').trim();
      const resource = params.resource ? String(params.resource).trim() : '';
      const rawScope = params.scope ? String(params.scope) : '';

      if (!rawRefresh) {
        return {
          statusCode: 400,
          body: { error: 'invalid_request', error_description: 'refresh_token is required' },
        };
      }

      const rtHash = sha256Hex(rawRefresh);
      const rt = this.refreshTokensByHash.get(rtHash);
      if (!rt) {
        return {
          statusCode: 400,
          body: { error: 'invalid_grant', error_description: 'Invalid refresh token' },
        };
      }

      if (rt.rotated || rt.revoked) {
        this.revokeGrant(rt.grantId);
        return {
          statusCode: 400,
          body: {
            error: 'invalid_grant',
            error_description: 'Refresh token reuse detected; grant revoked',
          },
        };
      }

      if (rt.expiresAt <= this.nowFn() || rt.clientId !== client.clientId) {
        return {
          statusCode: 400,
          body: { error: 'invalid_grant', error_description: 'Expired or mismatched refresh token' },
        };
      }

      const grant = this.grants.get(rt.grantId);
      if (!grant || grant.revoked) {
        return {
          statusCode: 400,
          body: { error: 'invalid_grant', error_description: 'Grant has been revoked' },
        };
      }

      if (resource && !this.isMatchingResource(grant.resource, resource)) {
        return {
          statusCode: 400,
          body: { error: 'invalid_target', error_description: 'Token resource does not match authorized resource' },
        };
      }

      const requestedScopes = parseScopeList(rawScope);
      if (requestedScopes.length > 0) {
        const disallowed = requestedScopes.filter((s) => !grant.scopes.includes(s));
        if (disallowed.length > 0) {
          return {
            statusCode: 400,
            body: {
              error: 'invalid_scope',
              error_description: `Cannot escalate scope on refresh: ${disallowed.join(' ')}`,
            },
          };
        }
      }

      rt.rotated = true;
      const effectiveGrant = requestedScopes.length > 0 ? { ...grant, scopes: requestedScopes } : grant;
      const tokenBody = this.mintTokenPair(effectiveGrant);
      grant.lastUsedAt = this.nowFn();
      this.persistState();
      return { statusCode: 200, body: tokenBody };
    }

    return {
      statusCode: 400,
      body: { error: 'unsupported_grant_type', error_description: `Unsupported grant_type: ${grantType}` },
    };
  }

  verifyAccessToken(rawToken, { expectedResource } = {}) {
    if (typeof rawToken !== 'string') return null;
    const token = rawToken.trim();
    if (!token) return null;

    this.pruneExpired();
    const candidateHash = sha256Hex(token);
    let matched = null;

    for (const [hash, entry] of this.accessTokensByHash.entries()) {
      if (timingSafeHexEqual(hash, candidateHash)) {
        matched = entry;
      }
    }

    if (!matched || matched.revoked || matched.expiresAt <= this.nowFn()) {
      return null;
    }

    const grant = this.grants.get(matched.grantId);
    if (!grant || grant.revoked) {
      return null;
    }

    if (expectedResource && !this.isMatchingResource(matched.resource, expectedResource)) {
      return null;
    }

    grant.lastUsedAt = this.nowFn();
    const basePrincipal = this.auth.buildPrincipal(matched.memberId, token);
    return {
      ...basePrincipal,
      authMethod: 'oauth',
      scopes: [...matched.scopes],
      clientId: matched.clientId,
      grantId: matched.grantId,
      resource: matched.resource,
    };
  }

  revokeToken(params = {}, { authorizationHeader } = {}) {
    const authResult = this.authenticateClient(params, authorizationHeader, {
      allowMissingForRevoke: true,
    });
    if (!authResult.ok) {
      return {
        statusCode: authResult.statusCode,
        body: { error: authResult.error, error_description: authResult.errorDescription },
        ...(authResult.wwwAuthenticate ? { wwwAuthenticate: authResult.wwwAuthenticate } : {}),
      };
    }

    const token = String(params.token ?? '').trim();
    if (!token) {
      return { statusCode: 200, body: {} };
    }

    const hash = sha256Hex(token);
    const rt = this.refreshTokensByHash.get(hash);
    if (rt && (!authResult.client || rt.clientId === authResult.client.clientId)) {
      this.revokeGrant(rt.grantId);
      return { statusCode: 200, body: {} };
    }

    const at = this.accessTokensByHash.get(hash);
    if (at && (!authResult.client || at.clientId === authResult.client.clientId)) {
      at.revoked = true;
      const grantHasActiveAt = [...this.accessTokensByHash.values()].some(
        (entry) => entry.grantId === at.grantId && !entry.revoked && entry.expiresAt > this.nowFn(),
      );
      if (!grantHasActiveAt && typeof this.onRevokeGrant === 'function') {
        this.onRevokeGrant(at.grantId);
      }
      this.persistState();
    }

    return { statusCode: 200, body: {} };
  }

  revokeGrant(grantId) {
    const grant = this.grants.get(grantId);
    if (!grant) return false;
    grant.revoked = true;
    grant.revokedAt = this.nowFn();

    for (const at of this.accessTokensByHash.values()) {
      if (at.grantId === grantId) at.revoked = true;
    }
    for (const rt of this.refreshTokensByHash.values()) {
      if (rt.grantId === grantId) rt.revoked = true;
    }

    if (typeof this.onRevokeGrant === 'function') {
      this.onRevokeGrant(grantId);
    }
    this.persistState();
    return true;
  }

  revokeMemberGrants(memberId) {
    let count = 0;
    for (const [grantId, grant] of this.grants.entries()) {
      if (grant.memberId === memberId && !grant.revoked) {
        this.revokeGrant(grantId);
        count += 1;
      }
    }
    return count;
  }

  listClients() {
    return [...this.clients.values()].map((c) => ({
      clientId: c.clientId,
      clientName: c.client_name,
      redirectUris: [...c.redirect_uris],
      authMethod: c.token_endpoint_auth_method,
      applicationType: c.application_type,
      dynamic: c.dynamic !== false,
      issuedAt: c.client_id_issued_at * 1000,
    }));
  }

  listGrants() {
    return [...this.grants.values()]
      .filter((g) => !g.revoked)
      .map((g) => ({
        grantId: g.grantId,
        clientId: g.clientId,
        clientName: g.clientName,
        memberId: g.memberId,
        memberName: ROSTER_MAP[g.memberId]?.name ?? g.memberId,
        scopes: [...g.scopes],
        resource: g.resource,
        createdAt: g.createdAt,
        lastUsedAt: g.lastUsedAt,
      }));
  }

  getStats() {
    this.pruneExpired();
    const activeGrants = [...this.grants.values()].filter((g) => !g.revoked).length;
    const activeAccessTokens = [...this.accessTokensByHash.values()].filter(
      (t) => !t.revoked && t.expiresAt > this.nowFn(),
    ).length;
    return {
      registeredClients: this.clients.size,
      activeGrants,
      activeAccessTokens,
      accessTokenTtlSec: this.accessTokenTtlSec,
      refreshTokenTtlSec: this.refreshTokenTtlSec,
    };
  }
}
