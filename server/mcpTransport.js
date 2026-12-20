import crypto from 'node:crypto';
import { executeMcpTool, MCP_TOOLS } from './mcpTools.js';

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

export const LATEST_PROTOCOL_VERSION = '2025-06-18';

export const SERVER_INFO = Object.freeze({
  name: 'ai-team-space-mcp',
  version: '1.0.0',
});

const MAX_NOTIFICATION_HISTORY = 100;
const SSE_HEARTBEAT_MS = 15_000;

function parseAllowedOrigins(raw) {
  if (Array.isArray(raw)) {
    const cleaned = raw.map((o) => String(o).trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : ['*'];
  }
  const str = String(raw ?? '').trim();
  if (!str) return ['*'];
  const cleaned = str.split(',').map((o) => o.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : ['*'];
}

function parseAccept(header) {
  const value = String(header ?? '*/*').toLowerCase();
  const acceptsJson = value.includes('application/json');
  const acceptsSse = value.includes('text/event-stream');
  const acceptsAny = value.includes('*/*');
  return { acceptsJson, acceptsSse, acceptsAny };
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf-8'));
    });
    req.on('error', reject);
  });
}

function makeRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function makeRpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

/**
 * MCP Streamable HTTP Transport Handler (spec 2025-06-18 / 2025-03-26 / 2024-11-05).
 * Supports POST (JSON or SSE response, single or batch JSON-RPC, stateful or stateless),
 * GET (server-push SSE stream with Last-Event-ID replay), DELETE (session termination),
 * OPTIONS (CORS preflight), and per-member Bearer authentication.
 */
export class McpStreamableHttpHandler {
  constructor(options = {}) {
    this.store = options.store;
    this.auth = options.auth;
    this.serverInfo = options.serverInfo ?? SERVER_INFO;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.resolveBaseUrl = options.resolveBaseUrl ?? null;
    this.allowedOrigins = parseAllowedOrigins(
      options.allowedOrigins ?? process.env.MCP_ALLOWED_ORIGINS,
    );

    this.sessions = new Map();
    this.allSseStreams = new Set();
    this.notificationSeq = 0;
    this.notificationHistory = [];

    this.unsubscribeEventBus = this.store.eventBus.subscribe((evt) => {
      this.broadcastEventNotification(evt);
    });
  }

  isOriginAllowed(origin) {
    if (!origin) return true;
    if (this.allowedOrigins.includes('*')) return true;
    return this.allowedOrigins.includes(origin);
  }

  buildCorsHeaders(req) {
    const origin = req.headers.origin;
    const isWildcard = this.allowedOrigins.includes('*');
    const headers = {
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers':
        'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, X-MCP-Response-Mode',
      'Access-Control-Expose-Headers':
        'Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate',
      'Cache-Control': 'no-store',
    };
    if (isWildcard) {
      headers['Access-Control-Allow-Origin'] = '*';
    } else if (origin && this.isOriginAllowed(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers.Vary = 'Origin';
    }
    return headers;
  }

  writeJson(req, res, statusCode, body, extraHeaders = {}) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      ...this.buildCorsHeaders(req),
      ...extraHeaders,
    });
    res.end(JSON.stringify(body));
  }

  broadcastEventNotification(evt) {
    this.notificationSeq += 1;
    const seq = this.notificationSeq;
    const rpcMessage = {
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: {
        level: 'info',
        logger: 'ai-team-space',
        data: evt,
      },
    };
    const serialized = `id: ${seq}\nevent: message\ndata: ${JSON.stringify(rpcMessage)}\n\n`;

    this.notificationHistory.push({ seq, frame: serialized });
    if (this.notificationHistory.length > MAX_NOTIFICATION_HISTORY) {
      this.notificationHistory.shift();
    }

    for (const stream of this.allSseStreams) {
      if (!stream.closed && !stream.res.writableEnded) {
        try {
          stream.res.write(serialized);
        } catch {
          this.cleanupSseStream(stream);
        }
      }
    }
  }

  cleanupSseStream(stream) {
    if (stream.closed) return;
    stream.closed = true;
    clearInterval(stream.heartbeat);
    this.allSseStreams.delete(stream);
    if (stream.session) {
      stream.session.sseStreams.delete(stream);
    }
    if (!stream.res.writableEnded) {
      try {
        stream.res.end();
      } catch {
        // Ignore already-closed sockets
      }
    }
  }

  createSession(principal, protocolVersion, clientInfo) {
    const id = crypto.randomUUID();
    const now = this.nowFn();
    const session = {
      id,
      memberId: principal.memberId,
      role: principal.role,
      authMethod: principal.authMethod ?? 'bearer',
      grantId: principal.grantId ?? null,
      protocolVersion,
      clientInfo: clientInfo ?? null,
      createdAt: now,
      lastSeenAt: now,
      sseStreams: new Set(),
    };
    this.sessions.set(id, session);
    return session;
  }

  resolveSession(sessionId, principal) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, statusCode: 404, error: `Unknown or expired MCP session: ${sessionId}` };
    }
    if (session.memberId !== principal.memberId) {
      return {
        ok: false,
        statusCode: 403,
        error: 'Session belongs to a different authenticated member',
      };
    }
    session.lastSeenAt = this.nowFn();
    return { ok: true, session };
  }

  revokeMemberSessions(memberId) {
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.memberId !== memberId) continue;
      for (const stream of [...session.sseStreams]) {
        this.cleanupSseStream(stream);
      }
      this.sessions.delete(sessionId);
    }
  }

  revokeGrantSessions(grantId) {
    if (!grantId) return;
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.grantId !== grantId) continue;
      for (const stream of [...session.sseStreams]) {
        this.cleanupSseStream(stream);
      }
      this.sessions.delete(sessionId);
    }
  }

  getStats() {
    const byMember = {};
    for (const session of this.sessions.values()) {
      byMember[session.memberId] = (byMember[session.memberId] ?? 0) + 1;
    }
    return {
      totalActiveSessions: this.sessions.size,
      byMember,
      protocolVersion: LATEST_PROTOCOL_VERSION,
      supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    };
  }

  close() {
    if (typeof this.unsubscribeEventBus === 'function') {
      this.unsubscribeEventBus();
      this.unsubscribeEventBus = null;
    }
    for (const stream of [...this.allSseStreams]) {
      this.cleanupSseStream(stream);
    }
    this.sessions.clear();
  }

  async dispatchMessage(msg, context) {
    const { principal } = context;

    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { response: makeRpcError(null, -32600, 'Invalid Request: expected JSON-RPC object') };
    }
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        response: makeRpcError(
          msg.id ?? null,
          -32600,
          'Invalid Request: jsonrpc must be "2.0" and method must be a string',
        ),
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const isNotification = !hasId;

    if (isNotification) {
      // Silently accept notifications/initialized, notifications/cancelled, etc.
      return { response: null };
    }

    const { id, method, params = {} } = msg;

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION;

      let createdSession = context.session;
      if (!createdSession) {
        createdSession = this.createSession(principal, negotiated, params?.clientInfo);
      } else {
        createdSession.protocolVersion = negotiated;
      }

      return {
        session: createdSession,
        protocolVersion: negotiated,
        response: makeRpcResult(id, {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
            logging: {},
          },
          serverInfo: this.serverInfo,
          instructions:
            'AI Team Space remote MCP server. Use get_state/list_tasks to inspect the real EventBus workspace, set_activity/post_event to report factual status updates, and request_approval for hard-gate user approvals.',
        }),
      };
    }

    if (method === 'ping') {
      return { response: makeRpcResult(id, {}) };
    }

    if (method === 'tools/list') {
      return { response: makeRpcResult(id, { tools: MCP_TOOLS }) };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      if (typeof toolName !== 'string' || !toolName.trim()) {
        return {
          response: makeRpcError(id, -32602, 'Invalid params: tools/call requires string params.name'),
        };
      }
      try {
        const result = executeMcpTool(toolName, params?.arguments ?? {}, {
          store: this.store,
          auth: this.auth,
          principal,
        });
        return {
          response: makeRpcResult(id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
            isError: false,
          }),
        };
      } catch (err) {
        if (err.rpcCode === -32602) {
          return { response: makeRpcError(id, -32602, err.message) };
        }
        const payload = {
          error: err.message,
          code: err.code ?? 'TOOL_ERROR',
          statusCode: err.statusCode ?? 400,
          ...(err.details ? { details: err.details } : {}),
        };
        return {
          response: makeRpcResult(id, {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            isError: true,
          }),
        };
      }
    }

    return { response: makeRpcError(id, -32601, `Method not found: ${method}`) };
  }

  async handleRequest(req, res, url) {
    const method = req.method ?? 'GET';
    const origin = req.headers.origin;

    if (origin && !this.isOriginAllowed(origin)) {
      this.writeJson(req, res, 403, { error: 'Origin not allowed' });
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(204, this.buildCorsHeaders(req));
      res.end();
      return;
    }

    const protocolHeader = req.headers['mcp-protocol-version'];
    if (protocolHeader && !SUPPORTED_PROTOCOL_VERSIONS.includes(String(protocolHeader))) {
      this.writeJson(req, res, 400, {
        error: `Unsupported MCP-Protocol-Version: ${protocolHeader}`,
        supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      });
      return;
    }

    const baseUrl = typeof this.resolveBaseUrl === 'function' ? this.resolveBaseUrl(req) : null;
    const authResult = this.auth.authenticateRequest(
      req,
      baseUrl
        ? {
            resourceMetadataUrl: `${baseUrl}/.well-known/oauth-protected-resource`,
            expectedResource: `${baseUrl}/mcp`,
          }
        : undefined,
    );
    if (!authResult.ok) {
      this.writeJson(
        req,
        res,
        authResult.statusCode,
        makeRpcError(null, -32001, authResult.error),
        { 'WWW-Authenticate': authResult.wwwAuthenticate },
      );
      return;
    }
    const { principal } = authResult;

    if (method === 'POST') {
      await this.handlePost(req, res, url, principal);
      return;
    }
    if (method === 'GET') {
      this.handleGet(req, res, principal);
      return;
    }
    if (method === 'DELETE') {
      this.handleDelete(req, res, principal);
      return;
    }

    this.writeJson(
      req,
      res,
      405,
      makeRpcError(null, -32600, `Method ${method} not allowed`),
      { Allow: 'GET, POST, DELETE, OPTIONS' },
    );
  }

  async handlePost(req, res, url, principal) {
    const accept = parseAccept(req.headers.accept);
    if (!accept.acceptsJson && !accept.acceptsSse && !accept.acceptsAny) {
      this.writeJson(
        req,
        res,
        406,
        makeRpcError(null, -32000, 'Not Acceptable: must accept application/json or text/event-stream'),
      );
      return;
    }

    const preferSse =
      (accept.acceptsSse && !accept.acceptsJson && !accept.acceptsAny) ||
      url.searchParams.get('stream') === '1' ||
      String(req.headers['x-mcp-response-mode'] ?? '').toLowerCase() === 'sse';

    const rawBody = await readRawBody(req);
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      this.writeJson(req, res, 400, makeRpcError(null, -32700, 'Parse error: invalid JSON'));
      return;
    }

    const isBatch = Array.isArray(parsed);
    if (isBatch && parsed.length === 0) {
      this.writeJson(req, res, 400, makeRpcError(null, -32600, 'Invalid Request: empty batch'));
      return;
    }

    const sessionIdHeader = req.headers['mcp-session-id'];
    let session = null;
    if (sessionIdHeader) {
      const resolved = this.resolveSession(String(sessionIdHeader), principal);
      if (!resolved.ok) {
        this.writeJson(req, res, resolved.statusCode, makeRpcError(null, -32000, resolved.error));
        return;
      }
      session = resolved.session;
    }

    const messages = isBatch ? parsed : [parsed];
    const responses = [];
    let responseProtocolVersion = session?.protocolVersion ?? LATEST_PROTOCOL_VERSION;

    for (const msg of messages) {
      const outcome = await this.dispatchMessage(msg, { principal, session });
      if (outcome.session) {
        session = outcome.session;
      }
      if (outcome.protocolVersion) {
        responseProtocolVersion = outcome.protocolVersion;
      }
      if (outcome.response) {
        responses.push(outcome.response);
      }
    }

    const extraHeaders = {
      'MCP-Protocol-Version': responseProtocolVersion,
      ...(session ? { 'Mcp-Session-Id': session.id } : {}),
    };

    if (responses.length === 0) {
      res.writeHead(202, {
        ...this.buildCorsHeaders(req),
        ...extraHeaders,
      });
      res.end();
      return;
    }

    const payload = isBatch ? responses : responses[0];

    if (preferSse) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...this.buildCorsHeaders(req),
        ...extraHeaders,
      });
      const seq = ++this.notificationSeq;
      res.write(`id: ${seq}\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`);
      res.end();
      return;
    }

    this.writeJson(req, res, 200, payload, extraHeaders);
  }

  handleGet(req, res, principal) {
    const accept = parseAccept(req.headers.accept);
    if (!accept.acceptsSse && !accept.acceptsAny) {
      this.writeJson(
        req,
        res,
        406,
        makeRpcError(null, -32000, 'Not Acceptable: GET /mcp requires text/event-stream'),
      );
      return;
    }

    const sessionIdHeader = req.headers['mcp-session-id'];
    let session = null;
    if (sessionIdHeader) {
      const resolved = this.resolveSession(String(sessionIdHeader), principal);
      if (!resolved.ok) {
        this.writeJson(req, res, resolved.statusCode, makeRpcError(null, -32000, resolved.error));
        return;
      }
      session = resolved.session;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...this.buildCorsHeaders(req),
      'MCP-Protocol-Version': session?.protocolVersion ?? LATEST_PROTOCOL_VERSION,
      ...(session ? { 'Mcp-Session-Id': session.id } : {}),
    });
    res.write(': mcp-stream-connected\n\n');

    const lastEventIdRaw = req.headers['last-event-id'];
    if (lastEventIdRaw !== undefined) {
      const lastEventId = Number(lastEventIdRaw);
      if (Number.isFinite(lastEventId)) {
        for (const entry of this.notificationHistory) {
          if (entry.seq > lastEventId) {
            res.write(entry.frame);
          }
        }
      }
    }

    const stream = {
      res,
      session,
      closed: false,
      heartbeat: setInterval(() => {
        if (!stream.closed && !res.writableEnded) {
          res.write(`: heartbeat ${this.nowFn()}\n\n`);
        }
      }, SSE_HEARTBEAT_MS),
    };
    stream.heartbeat.unref?.();

    this.allSseStreams.add(stream);
    if (session) {
      session.sseStreams.add(stream);
    }

    req.on('close', () => {
      this.cleanupSseStream(stream);
    });
  }

  handleDelete(req, res, principal) {
    const sessionIdHeader = req.headers['mcp-session-id'];
    if (!sessionIdHeader) {
      this.writeJson(
        req,
        res,
        400,
        makeRpcError(null, -32600, 'DELETE /mcp requires Mcp-Session-Id header'),
      );
      return;
    }

    const sessionId = String(sessionIdHeader);
    const resolved = this.resolveSession(sessionId, principal);
    if (!resolved.ok) {
      this.writeJson(req, res, resolved.statusCode, makeRpcError(null, -32000, resolved.error));
      return;
    }

    for (const stream of [...resolved.session.sseStreams]) {
      this.cleanupSseStream(stream);
    }
    this.sessions.delete(sessionId);

    res.writeHead(204, this.buildCorsHeaders(req));
    res.end();
  }
}
