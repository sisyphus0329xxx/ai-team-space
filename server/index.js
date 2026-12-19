import path from 'node:path';
import { createAppServer } from './app.js';
import { TeamSpaceStore } from './store.js';

const port = Number(process.env.PORT ?? 4173);
const host = process.env.HOST ?? '127.0.0.1';
const persistPath =
  process.env.AI_TEAM_SPACE_DATA ?? path.resolve(process.cwd(), 'data/state.json');
const mcpTokensPath =
  process.env.MCP_TOKENS_PATH ?? path.resolve(path.dirname(persistPath), 'mcp-tokens.json');
const mcpOAuthPath =
  process.env.MCP_OAUTH_PATH ?? path.resolve(path.dirname(persistPath), 'mcp-oauth.json');

const store = new TeamSpaceStore({ persistPath });
const { server } = createAppServer({ store, mcpTokensPath, mcpOAuthPath });

server.listen(port, host, () => {
  console.log(`[ai-team-space] Server listening on http://${host}:${port}`);
  console.log(`[ai-team-space] Remote MCP (Streamable HTTP): http://${host}:${port}/mcp`);
  console.log(`[ai-team-space] OAuth 2.1 Discovery: http://${host}:${port}/.well-known/oauth-authorization-server`);
});
