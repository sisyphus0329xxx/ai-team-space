import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TeamSpaceStore } from './store.js';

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

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, service: 'ai-team-space' });
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, store.getSnapshot());
        return;
      }

      if (method === 'GET' && pathname === '/api/widget') {
        sendJson(res, 200, store.getSnapshot().widget);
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

      if (method === 'POST' && (pathname === '/api/activity' || pathname === '/api/events')) {
        const body = await readJsonBody(req);
        const event = store.setActivity({
          memberId: String(body.memberId ?? ''),
          status: String(body.status ?? 'WORKING'),
          summary: String(body.summary ?? ''),
          taskId: body.taskId ? String(body.taskId) : undefined,
          source: body.source ? String(body.source) : 'captain_sync',
          timestamp: typeof body.timestamp === 'number' ? body.timestamp : undefined,
        });
        sendJson(res, 201, { event, snapshot: store.getSnapshot() });
        return;
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
      if (method === 'POST' && approvalMatch) {
        const body = await readJsonBody(req);
        const decision = body.decision === 'REJECTED' ? 'REJECTED' : 'APPROVED';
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

      const routineMatch = pathname.match(/^\/api\/routines\/([^/]+)\/promote$/);
      if (method === 'POST' && routineMatch) {
        const routine = store.promoteRoutine(routineMatch[1]);
        sendJson(res, 200, { routine, snapshot: store.getSnapshot() });
        return;
      }

      // Shared ESM modules accessible by browser frontend directly
      if (method === 'GET' && pathname.startsWith('/shared/')) {
        if (serveStaticFile(res, sharedDir, pathname.slice('/shared/'.length))) return;
      }

      // Static frontend files
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const target = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        if (serveStaticFile(res, publicDir, target)) return;
        if (serveStaticFile(res, publicDir, 'index.html')) return;
      }

      sendJson(res, 404, { error: 'Not Found', path: pathname });
    } catch (err) {
      sendJson(res, err.statusCode ?? 400, { error: err.message });
    }
  });

  return { server, store };
}
