import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TEAM_ROSTER } from '../shared/roster.js';
import { McpAuthManager } from '../server/mcpAuth.js';
import { computeS256Challenge, McpOAuthManager } from '../server/mcpOAuth.js';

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
    assert.equal(revealed.guides.geminiOAuth.authType, 'oauth2');
    assert.equal(revealed.guides.geminiOAuth.pkceMethod, 'S256');
    assert.deepEqual(revoked, ['claude']);
  });

  it('authenticates both static Bearer tokens and OAuth 2.1 access tokens with RFC 9728 resource_metadata', () => {
    const auth = new McpAuthManager({
      tokens: { gemini: 'static-gemini-token' },
      env: {},
    });
    const oauth = new McpOAuthManager({ auth, env: {} });
    auth.attachOAuthManager(oauth);

    const reg = oauth.registerClient({
      client_name: 'Gemini Client',
      redirect_uris: ['https://gemini.google.com/cb'],
    });
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = computeS256Challenge(verifier);
    const prepared = oauth.prepareAuthorization(
      {
        client_id: reg.body.client_id,
        redirect_uri: 'https://gemini.google.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'mcp:read',
      },
      'https://space.example.com',
    );
    const approved = oauth.completeAuthorization({
      requestId: prepared.pendingRequest.requestId,
      csrfToken: prepared.pendingRequest.csrfToken,
      cookieCsrfToken: prepared.pendingRequest.csrfToken,
      decision: 'approve',
      memberId: 'gemini',
      credential: 'static-gemini-token',
    });
    const tokenRes = oauth.exchangeToken({
      grant_type: 'authorization_code',
      client_id: reg.body.client_id,
      code: approved.code,
      redirect_uri: 'https://gemini.google.com/cb',
      code_verifier: verifier,
    });

    // Missing header includes RFC 9728 resource_metadata pointer
    const unauth = auth.authenticateRequest(
      { headers: {} },
      {
        resourceMetadataUrl: 'https://space.example.com/.well-known/oauth-protected-resource',
        expectedResource: 'https://space.example.com/mcp',
      },
    );
    assert.equal(unauth.ok, false);
    assert.equal(unauth.statusCode, 401);
    assert.ok(unauth.wwwAuthenticate.includes('resource_metadata="https://space.example.com/.well-known/oauth-protected-resource"'));

    // Static Bearer still works
    const bearerAuth = auth.authenticateRequest({
      headers: { authorization: 'Bearer static-gemini-token' },
    });
    assert.equal(bearerAuth.ok, true);
    assert.equal(bearerAuth.principal.authMethod, 'bearer');

    // OAuth token works with matching audience, fails on mismatch
    const oauthAuth = auth.authenticateRequest(
      { headers: { authorization: `Bearer ${tokenRes.body.access_token}` } },
      { expectedResource: 'https://space.example.com/mcp' },
    );
    assert.equal(oauthAuth.ok, true);
    assert.equal(oauthAuth.principal.authMethod, 'oauth');
    assert.equal(oauthAuth.principal.memberId, 'gemini');
    assert.deepEqual(oauthAuth.principal.scopes, ['mcp:read']);

    const wrongAud = auth.authenticateRequest(
      { headers: { authorization: `Bearer ${tokenRes.body.access_token}` } },
      { expectedResource: 'https://other.example.com/mcp' },
    );
    assert.equal(wrongAud.ok, false);
    assert.equal(wrongAud.statusCode, 401);
  });

  it('enforces per-tool OAuth scopes via assertToolScope', () => {
    const auth = new McpAuthManager({ tokens: { gemini: 'tok-g' }, env: {} });
    const readOnlyPrincipal = auth.buildPrincipal('gemini', 'at-read', {
      authMethod: 'oauth',
      scopes: ['mcp:read'],
    });

    assert.doesNotThrow(() => auth.assertToolScope(readOnlyPrincipal, 'get_state'));
    assert.doesNotThrow(() => auth.assertToolScope(readOnlyPrincipal, 'list_tasks'));
    assert.throws(
      () => auth.assertToolScope(readOnlyPrincipal, 'set_activity'),
      (err) => err.statusCode === 403 && err.code === 'INSUFFICIENT_SCOPE',
    );
    assert.throws(
      () => auth.assertToolScope(readOnlyPrincipal, 'post_event'),
      (err) => err.statusCode === 403 && err.code === 'INSUFFICIENT_SCOPE',
    );
    assert.throws(
      () => auth.assertToolScope(readOnlyPrincipal, 'request_approval'),
      (err) => err.statusCode === 403 && err.code === 'INSUFFICIENT_SCOPE',
    );
  });
});
