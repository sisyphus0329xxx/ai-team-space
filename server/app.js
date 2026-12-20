import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { getEventSchemaDescriptor } from '../shared/eventSchema.js';
import {
  buildDrillScenario,
  buildLiveReplayFrames,
  DRILL_SCENARIOS,
  reconstructSnapshotAtFrame,
} from '../shared/replayEngine.js';
import { TeamSpaceStore } from './store.js';
import { McpAuthManager } from './mcpAuth.js';
import { McpOAuthManager, renderAuthorizePage } from './mcpOAuth.js';
import { MCP_TOOLS } from './mcpTools.js';
import {
  LATEST_PROTOCOL_VERSION,
  McpStreamableHttpHandler,
  SUPPORTED_PROTOCOL_VERSIONS,
} from './mcpTransport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

export const MAX_CONCURRENT_SSE = 8;
export const SSE_HEARTBEAT_INTERVAL_MS = 18_000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sha256Digest(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

export function clientAcceptsGzip(req) {
  const header = String(req?.headers?.['accept-encoding'] ?? '').toLowerCase();
  if (!header) return false;
  for (const part of header.split(',')) {
    const [encRaw, ...params] = part.trim().split(';');
    const enc = encRaw.trim();
    if (enc !== 'gzip' && enc !== '*') continue;
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9.]+)$/);
      if (m) q = Number(m[1]);
    }
    if (q > 0) return true;
  }
  return false;
}

export function resolveDashboardBasicAuth(options = {}) {
  if (options.basicAuth === false || options.basicAuth === null) return null;
  if (options.basicAuth && typeof options.basicAuth === 'object') {
    const username = String(options.basicAuth.username ?? '').trim();
    const password = String(options.basicAuth.password ?? '');
    if (username && password) return { username, password };
    return null;
  }
  const raw =
    typeof options.basicAuth === 'string'
      ? options.basicAuth
      : process.env.DASHBOARD_BASIC_AUTH;
  if (raw && String(raw).trim()) {
    const trimmed = String(raw).trim();
    const idx = trimmed.indexOf(':');
    if (idx > 0) {
      return {
        username: trimmed.slice(0, idx),
        password: trimmed.slice(idx + 1),
      };
    }
  }
  const envUser = process.env.DASHBOARD_AUTH_USER;
  const envPass = process.env.DASHBOARD_AUTH_PASS;
  if (envUser && envPass) {
    return { username: String(envUser), password: String(envPass) };
  }
  return null;
}

function verifyDashboardBasicAuth(req, config) {
  if (!config) return true;
  const header = String(req?.headers?.authorization ?? '');
  const match = header.match(/^Basic\s+(\S+)$/i);
  if (!match) return false;
  let decoded = '';
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return false;
  }
  const sepIdx = decoded.indexOf(':');
  if (sepIdx < 0) return false;
  const suppliedUser = decoded.slice(0, sepIdx);
  const suppliedPass = decoded.slice(sepIdx + 1);
  const userOk = crypto.timingSafeEqual(sha256Digest(suppliedUser), sha256Digest(config.username));
  const passOk = crypto.timingSafeEqual(sha256Digest(suppliedPass), sha256Digest(config.password));
  return userOk && passOk;
}

function isPublicDashboardBypass(pathname) {
  return (
    pathname === '/mcp' ||
    pathname === '/mcp/' ||
    pathname.startsWith('/.well-known/') ||
    pathname.startsWith('/oauth/') ||
    pathname === '/api/health'
  );
}

export function sendJson(res, status, data, reqOverride) {
  const req = reqOverride ?? res._req;
  const raw = Buffer.from(JSON.stringify(data), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (req && status !== 204 && status !== 304 && clientAcceptsGzip(req)) {
    const compressed = zlib.gzipSync(raw);
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
    res.writeHead(status, headers);
    res.end(compressed);
    return;
  }
  res.writeHead(status, headers);
  res.end(raw);
}

export async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

async function readFormOrJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
  if (contentType.includes('application/json') || raw.startsWith('{')) {
    return JSON.parse(raw);
  }
  return Object.fromEntries(new URLSearchParams(raw).entries());
}

function parseCookies(req) {
  const header = String(req?.headers?.cookie ?? '');
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(html);
}

function serveStaticFile(res, baseDir, relPath) {
  const safePath = path.resolve(baseDir, relPath);
  if (!safePath.startsWith(baseDir) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
    return false;
  }
  const ext = path.extname(safePath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(safePath).pipe(res);
  return true;
}

export function createAppServer(options = {}) {
  const store = options.store ?? new TeamSpaceStore();
  const publicDir = options.publicDir ?? path.join(ROOT_DIR, 'public');
  const sharedDir = options.sharedDir ?? path.join(ROOT_DIR, 'shared');
  const dashboardBasicAuth = resolveDashboardBasicAuth(options);
  const maxSseConnections = options.maxSseConnections ?? MAX_CONCURRENT_SSE;
  const sseHeartbeatMs = options.sseHeartbeatMs ?? SSE_HEARTBEAT_INTERVAL_MS;
  const activeSseClients = new Set();
  const mcpAuth =
    options.mcpAuth ??
    new McpAuthManager({
      persistPath: options.mcpTokensPath,
      tokens: options.mcpTokens,
      nowFn: store.nowFn,
    });
  function resolvePublicBaseUrl(req) {
    const configured = options.mcpPublicUrl ?? process.env.MCP_PUBLIC_URL;
    if (configured && String(configured).trim()) {
      return String(configured).trim().replace(/\/+$/, '');
    }
    const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '127.0.0.1:4173');
    return `${proto}://${host}`;
  }

  const mcpOAuth =
    options.mcpOAuth ??
    new McpOAuthManager({
      auth: mcpAuth,
      persistPath: options.mcpOAuthPath,
      nowFn: store.nowFn,
      clients: options.mcpOAuthClients,
      registrationToken: options.mcpOAuthRegistrationToken,
      approvalSecret: options.mcpOAuthApprovalSecret,
      allowedRedirectHosts: options.mcpOAuthAllowedRedirectHosts,
    });
  mcpAuth.attachOAuthManager(mcpOAuth);

  const mcpHandler = new McpStreamableHttpHandler({
    store,
    auth: mcpAuth,
    allowedOrigins: options.mcpAllowedOrigins,
    resolveBaseUrl: resolvePublicBaseUrl,
    nowFn: store.nowFn,
  });
  mcpOAuth.onRevokeGrant = (grantId) => mcpHandler.revokeGrantSessions(grantId);
  mcpAuth.onRevokeMember = (memberId) => {
    mcpOAuth.revokeMemberGrants(memberId);
    mcpHandler.revokeMemberSessions(memberId);
  };

  function buildOAuthCorsHeaders(req) {
    const origin = req.headers.origin;
    const isWildcard = mcpHandler.allowedOrigins.includes('*');
    const headers = {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
      'Access-Control-Expose-Headers': 'WWW-Authenticate',
      'Cache-Control': 'no-store',
    };
    if (isWildcard) {
      headers['Access-Control-Allow-Origin'] = '*';
    } else if (origin && mcpHandler.isOriginAllowed(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers.Vary = 'Origin';
    }
    return headers;
  }

  function sendOAuthJson(req, res, status, data, extraHeaders = {}) {
    const raw = Buffer.from(JSON.stringify(data), 'utf8');
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      Pragma: 'no-cache',
      ...buildOAuthCorsHeaders(req),
      ...extraHeaders,
    };
    if (status !== 204 && status !== 304 && clientAcceptsGzip(req)) {
      const compressed = zlib.gzipSync(raw);
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = headers.Vary ? `${headers.Vary}, Accept-Encoding` : 'Accept-Encoding';
      res.writeHead(status, headers);
      res.end(compressed);
      return;
    }
    res.writeHead(status, headers);
    res.end(raw);
  }

  function buildOAuthSummary(baseUrl) {
    return {
      issuer: baseUrl,
      protectedResourceMetadata: `${baseUrl}/.well-known/oauth-protected-resource`,
      authorizationServerMetadata: `${baseUrl}/.well-known/oauth-authorization-server`,
      registrationEndpoint: `${baseUrl}/oauth/register`,
      authorizationEndpoint: `${baseUrl}/oauth/authorize`,
      tokenEndpoint: `${baseUrl}/oauth/token`,
      revocationEndpoint: `${baseUrl}/oauth/revoke`,
      pkceMethods: ['S256'],
      dcrEnabled: true,
      clients: mcpOAuth.listClients(),
      grants: mcpOAuth.listGrants(),
      stats: mcpOAuth.getStats(),
    };
  }

  function handleEventSse(req, res, url) {
    if (activeSseClients.size >= maxSseConnections) {
      res.setHeader('Retry-After', '5');
      sendJson(res, 429, {
        error: 'Too many concurrent SSE connections',
        code: 'SSE_LIMIT_EXCEEDED',
        limit: maxSseConnections,
      });
      return;
    }

    const rawLastEventId = req.headers['last-event-id'] ?? url.searchParams.get('lastEventId');
    const hasLastEventId =
      rawLastEventId !== undefined && rawLastEventId !== null && String(rawLastEventId).trim() !== '';

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const clientEntry = { res };
    activeSseClients.add(clientEntry);

    let replaying = true;
    let lastSentSeq = 0;
    const bufferedEvents = [];

    const writeFrame = (chunk) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(chunk);
    };

    const unsubscribeEvent = store.eventBus.subscribe((evt) => {
      if (replaying) {
        bufferedEvents.push(evt);
        return;
      }
      if (evt.seq <= lastSentSeq) return;
      lastSentSeq = evt.seq;
      writeFrame(`id: ${evt.seq}\nevent: event\ndata: ${JSON.stringify(evt)}\n\n`);
    });

    const unsubscribeSnap = store.subscribe((snapshot) => {
      if (replaying) return;
      const seq = snapshot?.eventBusMeta?.lastSeq ?? lastSentSeq;
      writeFrame(`id: ${seq}\ndata: ${JSON.stringify(snapshot)}\n\n`);
    });

    if (hasLastEventId) {
      const trimmed = String(rawLastEventId).trim();
      const validInt = /^\d+$/.test(trimmed);
      const parsedId = validInt ? Number(trimmed) : -1;

      if (!validInt || parsedId < 0) {
        const snapshot = store.getSnapshot();
        const meta = store.eventBus.getMeta();
        writeFrame(
          `id: ${meta.lastSeq}\nevent: resync\ndata: ${JSON.stringify({
            resync: true,
            reason: 'INVALID_LAST_EVENT_ID',
            lastEventId: trimmed,
            compactedThroughSeq: meta.compactedThroughSeq,
            earliestSeq: meta.earliestSeq,
            lastSeq: meta.lastSeq,
            snapshot,
          })}\n\n`,
        );
        lastSentSeq = meta.lastSeq;
      } else {
        const replay = store.replayEventsSince(parsedId);
        if (replay.resyncRequired) {
          writeFrame(
            `id: ${replay.lastSeq}\nevent: resync\ndata: ${JSON.stringify({
              resync: true,
              reason: replay.reason ?? 'EVENT_LOG_COMPACTED',
              lastEventId: parsedId,
              compactedThroughSeq: replay.compactedThroughSeq,
              earliestSeq: replay.earliestSeq,
              lastSeq: replay.lastSeq,
              snapshot: replay.snapshot,
            })}\n\n`,
          );
          lastSentSeq = replay.lastSeq;
        } else {
          lastSentSeq = parsedId;
          for (const evt of replay.events) {
            writeFrame(`id: ${evt.seq}\nevent: event\ndata: ${JSON.stringify(evt)}\n\n`);
            if (evt.seq > lastSentSeq) lastSentSeq = evt.seq;
          }
        }
      }
    } else {
      const snap = store.getSnapshot();
      const seq = snap?.eventBusMeta?.lastSeq ?? 0;
      writeFrame(`id: ${seq}\ndata: ${JSON.stringify(snap)}\n\n`);
      lastSentSeq = seq;
    }

    replaying = false;
    for (const evt of bufferedEvents) {
      if (evt.seq <= lastSentSeq) continue;
      lastSentSeq = evt.seq;
      writeFrame(`id: ${evt.seq}\nevent: event\ndata: ${JSON.stringify(evt)}\n\n`);
    }
    bufferedEvents.length = 0;

    const heartbeat = setInterval(() => {
      writeFrame(`: heartbeat ${Date.now()}\n\n`);
    }, sseHeartbeatMs);
    heartbeat.unref?.();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      unsubscribeEvent();
      unsubscribeSnap();
      activeSseClients.delete(clientEntry);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  const server = http.createServer(async (req, res) => {
    res._req = req;
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    try {
      if (
        dashboardBasicAuth &&
        !isPublicDashboardBypass(pathname) &&
        !verifyDashboardBasicAuth(req, dashboardBasicAuth)
      ) {
        res.setHeader('WWW-Authenticate', 'Basic realm="ai-team-space", charset="UTF-8"');
        sendJson(res, 401, {
          error: 'Unauthorized',
          code: 'BASIC_AUTH_REQUIRED',
        });
        return;
      }

      if (pathname === '/mcp' || pathname === '/mcp/') {
        await mcpHandler.handleRequest(req, res, url);
        return;
      }

      const isOAuthOrDiscoveryRoute =
        pathname === '/.well-known/oauth-protected-resource' ||
        pathname === '/.well-known/oauth-protected-resource/mcp' ||
        pathname === '/.well-known/oauth-authorization-server' ||
        pathname === '/oauth/register' ||
        pathname === '/oauth/token' ||
        pathname === '/oauth/revoke';

      if (isOAuthOrDiscoveryRoute) {
        const origin = req.headers.origin;
        if (origin && !mcpHandler.isOriginAllowed(origin)) {
          sendOAuthJson(req, res, 403, { error: 'Origin not allowed' });
          return;
        }
        if (method === 'OPTIONS') {
          res.writeHead(204, buildOAuthCorsHeaders(req));
          res.end();
          return;
        }
      }

      if (
        method === 'GET' &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp')
      ) {
        const baseUrl = resolvePublicBaseUrl(req);
        sendOAuthJson(req, res, 200, mcpOAuth.getProtectedResourceMetadata(baseUrl));
        return;
      }

      if (method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
        const baseUrl = resolvePublicBaseUrl(req);
        sendOAuthJson(req, res, 200, mcpOAuth.getAuthorizationServerMetadata(baseUrl));
        return;
      }

      if (method === 'POST' && pathname === '/oauth/register') {
        const body = await readJsonBody(req);
        const result = mcpOAuth.registerClient(body, {
          authorizationHeader: req.headers.authorization,
        });
        sendOAuthJson(
          req,
          res,
          result.statusCode,
          result.body,
          result.wwwAuthenticate ? { 'WWW-Authenticate': result.wwwAuthenticate } : {},
        );
        return;
      }

      if (method === 'GET' && pathname === '/oauth/authorize') {
        const baseUrl = resolvePublicBaseUrl(req);
        const prepared = mcpOAuth.prepareAuthorization(url.searchParams, baseUrl);
        if (!prepared.ok) {
          if (prepared.redirect && prepared.redirectUrl) {
            res.writeHead(302, { Location: prepared.redirectUrl, 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          sendHtml(
            res,
            prepared.statusCode ?? 400,
            renderAuthorizePage({
              fatalError: prepared.errorDescription,
              errorCode: prepared.error,
            }),
          );
          return;
        }

        const secureFlag = baseUrl.startsWith('https://') ? '; Secure' : '';
        sendHtml(
          res,
          200,
          renderAuthorizePage({
            client: prepared.client,
            pendingRequest: prepared.pendingRequest,
            selectedMemberId: prepared.pendingRequest.memberHint,
          }),
          {
            'Set-Cookie': `ats_oauth_csrf=${encodeURIComponent(prepared.pendingRequest.csrfToken)}; HttpOnly; SameSite=Lax; Path=/oauth/authorize${secureFlag}`,
          },
        );
        return;
      }

      if (method === 'POST' && pathname === '/oauth/authorize') {
        const body = await readFormOrJsonBody(req);
        const cookies = parseCookies(req);
        const wantsJson = String(req.headers.accept ?? '').toLowerCase().includes('application/json');
        const outcome = mcpOAuth.completeAuthorization({
          requestId: body.request_id,
          csrfToken: body.csrf_token,
          cookieCsrfToken: cookies.ats_oauth_csrf,
          decision: body.decision,
          memberId: body.member_id,
          credential: body.credential,
        });

        if (!outcome.ok) {
          if (outcome.retryable && !wantsJson) {
            sendHtml(
              res,
              outcome.statusCode ?? 401,
              renderAuthorizePage({
                client: outcome.client,
                pendingRequest: outcome.pendingRequest,
                selectedMemberId: outcome.selectedMemberId,
                error: outcome.error,
              }),
            );
            return;
          }
          if (wantsJson) {
            sendJson(res, outcome.statusCode ?? 400, {
              error: outcome.error ?? 'invalid_request',
              error_description: outcome.errorDescription ?? outcome.error,
            });
            return;
          }
          sendHtml(
            res,
            outcome.statusCode ?? 400,
            renderAuthorizePage({
              fatalError: outcome.errorDescription ?? outcome.error,
              errorCode: outcome.error,
            }),
          );
          return;
        }

        const clearCookie = 'ats_oauth_csrf=; HttpOnly; SameSite=Lax; Path=/oauth/authorize; Max-Age=0';
        if (wantsJson) {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Set-Cookie': clearCookie,
          });
          res.end(
            JSON.stringify({
              ok: true,
              denied: Boolean(outcome.denied),
              redirectUrl: outcome.redirectUrl,
              code: outcome.code,
              state: outcome.state,
              iss: outcome.iss,
            }),
          );
          return;
        }

        res.writeHead(302, {
          Location: outcome.redirectUrl,
          'Cache-Control': 'no-store',
          'Set-Cookie': clearCookie,
        });
        res.end();
        return;
      }

      if (method === 'POST' && pathname === '/oauth/token') {
        const body = await readFormOrJsonBody(req);
        const result = mcpOAuth.exchangeToken(body, {
          authorizationHeader: req.headers.authorization,
        });
        sendOAuthJson(
          req,
          res,
          result.statusCode,
          result.body,
          result.wwwAuthenticate ? { 'WWW-Authenticate': result.wwwAuthenticate } : {},
        );
        return;
      }

      if (method === 'POST' && pathname === '/oauth/revoke') {
        const body = await readFormOrJsonBody(req);
        const result = mcpOAuth.revokeToken(body, {
          authorizationHeader: req.headers.authorization,
        });
        sendOAuthJson(
          req,
          res,
          result.statusCode,
          result.body,
          result.wwwAuthenticate ? { 'WWW-Authenticate': result.wwwAuthenticate } : {},
        );
        return;
      }

      if (method === 'GET' && pathname === '/.well-known/mcp.json') {
        const baseUrl = resolvePublicBaseUrl(req);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        res.end(
          JSON.stringify({
            name: 'ai-team-space-mcp',
            version: '1.0.0',
            transport: 'streamable-http',
            endpoint: `${baseUrl}/mcp`,
            protocolVersion: LATEST_PROTOCOL_VERSION,
            supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
            authentication: {
              type: 'oauth2',
              methods: ['oauth2', 'bearer'],
              header: 'Authorization',
              scheme: 'Bearer',
              protectedResourceMetadata: `${baseUrl}/.well-known/oauth-protected-resource`,
              authorizationServerMetadata: `${baseUrl}/.well-known/oauth-authorization-server`,
              registrationEndpoint: `${baseUrl}/oauth/register`,
              pkce: 'S256',
            },
            tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
          }),
        );
        return;
      }

      if (method === 'GET' && pathname === '/api/health') {
        const baseUrl = resolvePublicBaseUrl(req);
        const oauthStats = mcpOAuth.getStats();
        sendJson(res, 200, {
          ok: true,
          service: 'ai-team-space',
          eventSchemaVersion: store.eventBus.getMeta().schemaVersion,
          mcp: {
            endpoint: '/mcp',
            transport: 'streamable-http',
            protocolVersion: LATEST_PROTOCOL_VERSION,
            toolsCount: MCP_TOOLS.length,
            activeSessions: mcpHandler.getStats().totalActiveSessions,
            oauth: {
              enabled: true,
              protectedResourceMetadata: `${baseUrl}/.well-known/oauth-protected-resource`,
              authorizationServerMetadata: `${baseUrl}/.well-known/oauth-authorization-server`,
              registeredClients: oauthStats.registeredClients,
              activeGrants: oauthStats.activeGrants,
            },
          },
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        const projectId = url.searchParams.get('projectId') || undefined;
        sendJson(res, 200, store.getSnapshot(projectId ? { projectId } : undefined));
        return;
      }

      if (method === 'GET' && pathname === '/api/tasks') {
        const result = store.queryTasks({
          projectId: url.searchParams.get('projectId') || undefined,
          ownerId: url.searchParams.get('ownerId') || undefined,
          status: url.searchParams.get('status') || undefined,
          search: url.searchParams.get('search') || undefined,
          limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/mcp/connectors') {
        const baseUrl = resolvePublicBaseUrl(req);
        const endpointUrl = `${baseUrl}/mcp`;
        const stats = mcpHandler.getStats();
        sendJson(res, 200, {
          endpointUrl,
          transport: 'streamable-http',
          protocolVersion: LATEST_PROTOCOL_VERSION,
          supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
          authScheme: 'Bearer',
          authModes: ['oauth2_pkce_dcr', 'bearer'],
          oauth: buildOAuthSummary(baseUrl),
          tools: MCP_TOOLS.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            readOnly: Boolean(t.annotations?.readOnlyHint),
          })),
          stats,
          members: mcpAuth.listConnectors(endpointUrl, stats.byMember),
        });
        return;
      }

      const mcpRevokeGrantMatch = pathname.match(/^\/api\/mcp\/oauth\/grants\/([^/]+)\/revoke$/);
      if (method === 'POST' && mcpRevokeGrantMatch) {
        const grantId = decodeURIComponent(mcpRevokeGrantMatch[1]);
        const revoked = mcpOAuth.revokeGrant(grantId);
        if (!revoked) {
          sendJson(res, 404, { error: `OAuth grant not found: ${grantId}` });
          return;
        }
        const baseUrl = resolvePublicBaseUrl(req);
        sendJson(res, 200, {
          revoked: true,
          grantId,
          oauth: buildOAuthSummary(baseUrl),
        });
        return;
      }

      const mcpRevealMatch = pathname.match(/^\/api\/mcp\/connectors\/([^/]+)\/reveal$/);
      if (method === 'POST' && mcpRevealMatch) {
        const endpointUrl = `${resolvePublicBaseUrl(req)}/mcp`;
        sendJson(res, 200, mcpAuth.revealMemberConnector(mcpRevealMatch[1], endpointUrl));
        return;
      }

      const mcpRotateMatch = pathname.match(/^\/api\/mcp\/connectors\/([^/]+)\/rotate$/);
      if (method === 'POST' && mcpRotateMatch) {
        const endpointUrl = `${resolvePublicBaseUrl(req)}/mcp`;
        sendJson(res, 200, mcpAuth.rotateMemberToken(mcpRotateMatch[1], endpointUrl));
        return;
      }

      if (method === 'GET' && pathname === '/api/projects') {
        sendJson(res, 200, { projects: store.getProjects() });
        return;
      }

      if (method === 'GET' && pathname === '/api/retrospective/today') {
        const projectId = url.searchParams.get('projectId') || undefined;
        const retro = store.getDailyRetrospective({ projectId });
        if (url.searchParams.get('format') === 'markdown') {
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(retro.markdown);
          return;
        }
        sendJson(res, 200, retro);
        return;
      }

      if (method === 'GET' && pathname === '/api/widget') {
        sendJson(res, 200, store.getSnapshot().widget);
        return;
      }

      if (method === 'GET' && pathname === '/api/events/schema') {
        sendJson(res, 200, getEventSchemaDescriptor());
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        const accept = String(req.headers.accept ?? '').toLowerCase();
        if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
          handleEventSse(req, res, url);
          return;
        }
        if (url.searchParams.has('since')) {
          const sinceRaw = String(url.searchParams.get('since') ?? '').trim();
          if (!/^\d+$/.test(sinceRaw)) {
            sendJson(res, 400, {
              error: 'since must be a non-negative integer',
              code: 'INVALID_SINCE_SEQ',
            });
            return;
          }
          const result = store.replayEventsSince(Number(sinceRaw), {
            type: url.searchParams.get('type') || undefined,
            kind: url.searchParams.get('kind') || undefined,
            channel: url.searchParams.get('channel') || undefined,
            memberId: url.searchParams.get('memberId') || undefined,
            projectId: url.searchParams.get('projectId') || undefined,
            limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
          });
          if (result.resyncRequired) {
            res.setHeader('X-Resync-Required', 'true');
          }
          sendJson(res, 200, result);
          return;
        }
        const events = store.queryEvents({
          type: url.searchParams.get('type') || undefined,
          kind: url.searchParams.get('kind') || undefined,
          channel: url.searchParams.get('channel') || undefined,
          memberId: url.searchParams.get('memberId') || undefined,
          projectId: url.searchParams.get('projectId') || undefined,
          limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
        });
        sendJson(res, 200, {
          meta: store.eventBus.getMeta(),
          events,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/stream') {
        handleEventSse(req, res, url);
        return;
      }

      // Canonical TeamEvent v1.0 publish endpoint
      if (method === 'POST' && pathname === '/api/events') {
        const body = await readJsonBody(req);
        const result = store.publishEvent(body);
        sendJson(res, result.deduplicated ? 200 : 201, {
          accepted: result.accepted,
          deduplicated: result.deduplicated,
          event: result.event,
          snapshot: store.getSnapshot(),
        });
        return;
      }

      // Legacy setActivity adapter endpoint
      if (method === 'POST' && pathname === '/api/activity') {
        const body = await readJsonBody(req);
        const event = store.setActivity(body);
        sendJson(res, 201, { event, snapshot: store.getSnapshot() });
        return;
      }

      // Pure liveness heartbeat preserving business status
      if (method === 'POST' && pathname === '/api/heartbeat') {
        const body = await readJsonBody(req);
        const event = store.sendHeartbeat(
          String(body.memberId ?? ''),
          body.summary ? String(body.summary) : undefined,
        );
        sendJson(res, 201, { event, snapshot: store.getSnapshot() });
        return;
      }

      if (method === 'GET' && pathname === '/api/approvals') {
        const items = store.queryApprovals({
          status: url.searchParams.get('status') || undefined,
          category: url.searchParams.get('category') || undefined,
          requesterId: url.searchParams.get('requesterId') || undefined,
          projectId: url.searchParams.get('projectId') || undefined,
        });
        sendJson(res, 200, {
          pendingCount: store.queryApprovals({ status: 'PENDING' }).length,
          approvals: items,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/approvals') {
        const body = await readJsonBody(req);
        const { approval, deduplicated } = store.createApprovalWithMeta(body);
        sendJson(res, deduplicated ? 200 : 201, {
          approval,
          deduplicated,
          snapshot: store.getSnapshot(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/approvals/batch') {
        const body = await readJsonBody(req);
        const results = store.batchResolveApprovals(
          body.ids,
          String(body.decision ?? 'APPROVED'),
          body.note ? String(body.note) : '',
        );
        sendJson(res, 200, { results, snapshot: store.getSnapshot() });
        return;
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
      if (method === 'POST' && approvalMatch) {
        const body = await readJsonBody(req);
        const decision = String(body.decision ?? 'APPROVED');
        const approval = store.resolveApproval(
          approvalMatch[1],
          decision,
          body.note ? String(body.note) : '',
        );
        sendJson(res, 200, { approval, snapshot: store.getSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/inbox') {
        const body = await readJsonBody(req);
        const item = store.submitNotionInbox({
          authorId: String(body.authorId ?? ''),
          projectId: body.projectId ? String(body.projectId) : undefined,
          title: String(body.title ?? ''),
          excerpt: String(body.excerpt ?? ''),
          targetPage: String(body.targetPage ?? 'Rain的工作空间'),
        });
        sendJson(res, 201, { item, snapshot: store.getSnapshot() });
        return;
      }

      const inboxCommitMatch = pathname.match(/^\/api\/inbox\/([^/]+)\/commit$/);
      if (method === 'POST' && inboxCommitMatch) {
        const body = await readJsonBody(req);
        const item = store.commitNotionInbox(inboxCommitMatch[1], String(body.actorId ?? ''));
        sendJson(res, 200, { item, snapshot: store.getSnapshot() });
        return;
      }

      if (method === 'GET' && pathname === '/api/budget') {
        sendJson(res, 200, store.getBudgetState());
        return;
      }

      if (method === 'POST' && pathname === '/api/budget/usage') {
        const body = await readJsonBody(req);
        const result = store.recordTokenUsage(body);
        sendJson(res, 201, { ...result, snapshot: store.getSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/budget/override') {
        const body = await readJsonBody(req);
        const result = store.grantBudgetOverride(body);
        sendJson(res, 200, { ...result, snapshot: store.getSnapshot() });
        return;
      }

      if (method === 'GET' && pathname === '/api/replay/scenarios') {
        sendJson(res, 200, {
          scenarios: DRILL_SCENARIOS,
          liveEventCount: store.eventBus.getAll().length,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/replay/timeline') {
        const frames = buildLiveReplayFrames(store.eventBus.getAll());
        const liveSnap = store.getSnapshot();
        sendJson(res, 200, {
          source: 'live',
          isolated: true,
          frames,
          finalSnapshot: reconstructSnapshotAtFrame(frames, frames.length - 1, {
            baseTasks: liveSnap.tasks,
            baseHandoffs: liveSnap.handoffs,
            baseDigest: liveSnap.digest,
            baseRoutines: liveSnap.routines,
            baseNotionInbox: liveSnap.notionInbox,
          }),
        });
        return;
      }

      const drillMatch = pathname.match(/^\/api\/replay\/drill\/([^/]+)$/);
      if (method === 'POST' && drillMatch) {
        const drill = buildDrillScenario(drillMatch[1], store.nowFn());
        const finalSnapshot = reconstructSnapshotAtFrame(
          drill.frames,
          drill.frames.length - 1,
        );
        sendJson(res, 200, {
          ...drill,
          finalSnapshot,
        });
        return;
      }

      const routineMatch = pathname.match(/^\/api\/routines\/([^/]+)\/promote$/);
      if (method === 'POST' && routineMatch) {
        const routine = store.promoteRoutine(routineMatch[1]);
        sendJson(res, 200, { routine, snapshot: store.getSnapshot() });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/shared/')) {
        if (serveStaticFile(res, sharedDir, pathname.slice('/shared/'.length))) return;
      }

      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const target = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        if (serveStaticFile(res, publicDir, target)) return;
        if (serveStaticFile(res, publicDir, 'index.html')) return;
      }

      sendJson(res, 404, { error: 'Not Found', path: pathname });
    } catch (err) {
      sendJson(res, err.statusCode ?? 400, {
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.details ? { details: err.details } : {}),
      });
    }
  });

  server.on('close', () => {
    mcpHandler.close();
  });

  return { server, store, mcpAuth, mcpOAuth, mcpHandler };
}
