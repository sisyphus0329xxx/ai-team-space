import path from 'node:path';
import { createAppServer, resolveDashboardBasicAuth } from './app.js';
import { resolveDataPaths } from './eventLog.js';
import { TeamSpaceStore } from './store.js';

const port = Number(process.env.PORT ?? 4173);
const host = process.env.HOST ?? '127.0.0.1';
const dataInput = process.env.AI_TEAM_SPACE_DATA ?? path.resolve(process.cwd(), 'data');
const paths = resolveDataPaths(dataInput);
const mcpTokensPath =
  process.env.MCP_TOKENS_PATH ?? path.resolve(paths.dataDir, 'mcp-tokens.json');
const mcpOAuthPath =
  process.env.MCP_OAUTH_PATH ?? path.resolve(paths.dataDir, 'mcp-oauth.json');

const store = new TeamSpaceStore({
  dataDir: paths.dataDir,
  persistPath: paths.persistPath,
  eventLogPath: paths.eventLogPath,
  snapshotPath: paths.snapshotPath,
});

const expirySweep = setInterval(() => {
  store.expirePendingApprovals();
}, 60_000);
expirySweep.unref?.();

const basicAuth = resolveDashboardBasicAuth();
const { server } = createAppServer({ store, mcpTokensPath, mcpOAuthPath });

server.listen(port, host, () => {
  console.log(`[ai-team-space] Server listening on http://${host}:${port}`);
  console.log(`[ai-team-space] Event log (JSONL): ${paths.eventLogPath}`);
  console.log(`[ai-team-space] Dashboard Basic Auth: ${basicAuth ? 'enabled' : 'disabled (set DASHBOARD_BASIC_AUTH=user:pass)'}`);
  console.log(`[ai-team-space] Remote MCP (Streamable HTTP): http://${host}:${port}/mcp`);
  console.log(`[ai-team-space] OAuth 2.1 Discovery: http://${host}:${port}/.well-known/oauth-authorization-server`);
});
