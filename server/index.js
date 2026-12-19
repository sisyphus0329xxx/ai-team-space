import path from 'node:path';
import { createAppServer } from './app.js';
import { TeamSpaceStore } from './store.js';

const port = Number(process.env.PORT ?? 4173);
const persistPath =
  process.env.AI_TEAM_SPACE_DATA ?? path.resolve(process.cwd(), 'data/state.json');

const store = new TeamSpaceStore({ persistPath });
const { server } = createAppServer({ store });

server.listen(port, '127.0.0.1', () => {
  console.log(`[ai-team-space] Server listening on http://127.0.0.1:${port}`);
});
