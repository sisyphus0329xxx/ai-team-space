import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TEAM_ROSTER } from '../shared/roster.js';
import { McpAuthManager } from '../server/mcpAuth.js';

const tempDirs = [];

function makeTempPath(filename = 'mcp-tokens.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-mcp-auth-'));
  tempDirs.push(dir);
  return path.join(dir, filename);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('MCP Bearer Auth Manager', () => {
  it('auto-provisions strong tokens for all 7 members and persists with 0600 mode', () => {
    const persistPath = makeTempPath();
    const auth = new McpAuthManager({ persistPath, env: {} });

    const list = auth.listConnectors('https://space.example.com/mcp');
    assert.equal(list.length, TEAM_ROSTER.length);
    for (const item of list) {
      assert.equal(item.configured, true);
      assert.ok(item.tokenPreview.includes('••••'));
    }

    assert.equal(fs.existsSync(persistPath), true);
    const mode = fs.statSync(persistPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // Reloading from disk preserves exact same tokens
    const claudeRevealed = auth.revealMemberConnector('claude', 'https://space.example.com/mcp');
    const reloaded = new McpAuthManager({ persistPath, env: {} });
    const principal = reloaded.verifyToken(claudeRevealed.token);
    assert.equal(principal?.memberId, 'claude');
    assert.equal(principal?.role, 'member');
  });

  it('supports explicit MCP_BEARER_TOKENS JSON and CSV, restricting active set strictly', () => {
    const jsonAuth = new McpAuthManager({
      env: {
        MCP_BEARER_TOKENS: JSON.stringify({ muse: 'tok-muse-json', claude: 'tok-claude-json' }),
      },
    });
    assert.equal(jsonAuth.verifyToken('tok-muse-json')?.role, 'captain');
    assert.equal(jsonAuth.verifyToken('tok-claude-json')?.memberId, 'claude');
    assert.equal(jsonAuth.verifyToken('tok-grok-missing'), null);
    assert.equal(
      jsonAuth.listConnectors('http://127.0.0.1:4173/mcp').find((m) => m.memberId === 'grok').configured,
      false,
    );

    const csvAuth = new McpAuthManager({
      env: {
        MCP_BEARER_TOKENS: 'muse:tok-muse-csv, grok:tok-grok-csv',
      },
    });
    assert.equal(csvAuth.verifyToken('tok-muse-csv')?.memberId, 'muse');
    assert.equal(csvAuth.verifyToken('tok-grok-csv')?.memberId, 'grok');
    assert.equal(csvAuth.verifyToken('tok-claude-missing'), null);
  });

  it('supports single MCP_BEARER_TOKEN mapped to captain muse only', () => {
    const auth = new McpAuthManager({
      env: { MCP_BEARER_TOKEN: 'single-captain-secret' },
    });
    const principal = auth.verifyToken('single-captain-secret');
    assert.equal(principal?.memberId, 'muse');
    assert.equal(principal?.role, 'captain');
    const list = auth.listConnectors('http://127.0.0.1:4173/mcp');
    assert.equal(list.filter((m) => m.configured).length, 1);
  });

  it('rejects missing, non-Bearer, or invalid Authorization headers with 401 and WWW-Authenticate', () => {
    const auth = new McpAuthManager({
      tokens: { muse: 'valid-muse-token' },
    });

    for (const badHeader of [undefined, '', 'Basic dXNlcjpwYXNz', 'Bearer', 'Bearer wrong-token']) {
      const res = auth.authenticateRequest({
        headers: badHeader !== undefined ? { authorization: badHeader } : {},
      });
      assert.equal(res.ok, false);
      assert.equal(res.statusCode, 401);
      assert.ok(res.wwwAuthenticate.includes('Bearer'));
    }

    const okRes = auth.authenticateRequest({
      headers: { authorization: 'Bearer valid-muse-token' },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.principal.memberId, 'muse');
  });

  it('enforces anti-spoofing: members cannot impersonate others while captain muse can sync any', () => {
    const auth = new McpAuthManager({
      tokens: { muse: 'tok-muse', claude: 'tok-claude' },
    });
    const muse = auth.verifyToken('tok-muse');
    const claude = auth.verifyToken('tok-claude');

    assert.doesNotThrow(() => auth.assertMemberAccess(muse, 'claude'));
    assert.doesNotThrow(() => auth.assertMemberAccess(muse, 'gemini'));
    assert.doesNotThrow(() => auth.assertMemberAccess(claude, 'claude'));

    assert.throws(
      () => auth.assertMemberAccess(claude, 'muse'),
      (err) => err.statusCode === 403 && err.code === 'FORBIDDEN_IMPERSONATION',
    );
    assert.throws(
      () => auth.assertMemberAccess(claude, 'grok'),
      (err) => err.statusCode === 403 && err.code === 'FORBIDDEN_IMPERSONATION',
    );
    assert.throws(
      () => auth.assertMemberAccess(muse, 'unknown-agent'),
      (err) => err.statusCode === 400,
    );
  });

  it('never leaks plaintext tokens in listConnectors, and rotate invalidates old token & revokes sessions', () => {
    const persistPath = makeTempPath();
    const revoked = [];
    const auth = new McpAuthManager({
      persistPath,
      env: {},
      onRevokeMember: (memberId) => revoked.push(memberId),
    });

    const revealed = auth.revealMemberConnector('claude', 'https://team.example/mcp');
    assert.ok(revealed.token.startsWith('ats_claude_'));
    assert.equal(revealed.authHeader, `Bearer ${revealed.token}`);
    assert.equal(revealed.guides.claudeWeb.url, 'https://team.example/mcp');
    assert.equal(revealed.guides.chatgptWeb.bearerToken, revealed.token);
    assert.ok(revealed.guides.mcpJson.includes('streamable-http'));
    assert.ok(revealed.guides.curlCommand.includes(revealed.token));

    const listJson = JSON.stringify(auth.listConnectors('https://team.example/mcp'));
    assert.equal(listJson.includes(revealed.token), false);

    const rotated = auth.rotateMemberToken('claude', 'https://team.example/mcp');
    assert.equal(rotated.rotated, true);
    assert.notEqual(rotated.token, revealed.token);
    assert.equal(auth.verifyToken(revealed.token), null);
    assert.equal(auth.verifyToken(rotated.token)?.memberId, 'claude');
    assert.deepEqual(revoked, ['claude']);
  });
});
