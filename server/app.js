import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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
import { MCP_TOOLS } from './mcpTools.js';
import {
  LATEST_PROTOCOL_VERSION,
  McpStreamableHttpHandler,
  SUPPORTED_PROTOCOL_VERSIONS,
} from './mcpTransport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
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
  const mcpAuth =
    options.mcpAuth ??
    new McpAuthManager({
      persistPath: options.mcpTokensPath,
      tokens: options.mcpTokens,
      nowFn: store.nowFn,
    });
  const mcpHandler = new McpStreamableHttpHandler({
    store,
    auth: mcpAuth,
    allowedOrigins: options.mcpAllowedOrigins,
    nowFn: store.nowFn,
  });
  mcpAuth.onRevokeMember = (memberId) => mcpHandler.revokeMemberSessions(memberId);

  function resolvePublicBaseUrl(req) {
    const configured = options.mcpPublicUrl ?? process.env.MCP_PUBLIC_URL;
    if (configured && String(configured).trim()) {
      return String(configured).trim().replace(/\/+$/, '');
    }
    const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '127.0.0.1:4173');
    return `${proto}://${host}`;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    try {
      if (pathname === '/mcp' || pathname === '/mcp/') {
        await mcpHandler.handleRequest(req, res, url);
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
              type: 'bearer',
              header: 'Authorization',
              scheme: 'Bearer',
            },
            tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
          }),
        );
        return;
      }

      if (method === 'GET' && pathname === '/api/health') {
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
        const endpointUrl = `${resolvePublicBaseUrl(req)}/mcp`;
        const stats = mcpHandler.getStats();
        sendJson(res, 200, {
          endpointUrl,
          transport: 'streamable-http',
          protocolVersion: LATEST_PROTOCOL_VERSION,
          supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
          authScheme: 'Bearer',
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
        const events = store.queryEvents({
          type: url.searchParams.get('type') || undefined,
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
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify(store.getSnapshot())}\n\n`);
        const unsubscribe = store.subscribe((snapshot) => {
          res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
        });
        const heartbeat = setInterval(() => {
          res.write(`: heartbeat ${Date.now()}\n\n`);
        }, 15_000);
        req.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
        });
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
        const approval = store.createApproval(body);
        sendJson(res, 201, { approval, snapshot: store.getSnapshot() });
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

  return { server, store, mcpAuth, mcpHandler };
}
